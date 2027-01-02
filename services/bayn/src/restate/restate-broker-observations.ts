import { executionServiceName } from './execution-service-names'
import * as restate from '@restatedev/restate-sdk'
import { Clock, Result, Schema } from 'effect'
import { assign, getNextSnapshot, setup, type SnapshotFrom } from 'xstate'

import { mutationConsistencyDelayMs } from '../broker/alpaca/model'
import type { BrokerNotification, BrokerNotificationError } from '../broker/notifications'
import type { BrokerSourceProjectionAttempt } from '../broker/trade-update-projection'
import type { ExecutionWakeup, ProtectionReleaseReference } from '../execution/events'
import {
  GitSourceRevisionSchema,
  Sha256Schema,
  UtcInstantSchema,
  UtcSourceTimestampSchema,
  strictParseOptions,
} from '../schemas'
import { parseUtcMillis } from '../time'

const key = 'observation'
const previousKey = 'polling'
const budgetKey = 'next-poll-not-before-ms'
const activityEvidenceKey = 'activity-evidence'
const orderPageHintsKey = 'order-page-hints'
const pendingProtectionKey = 'pending-protection-release'
const consecutiveUnavailableKey = 'consecutive-unavailable-polls'
export const maximumOrderPageHints = 8
const PendingProtectionReleaseSchema = Schema.Struct({
  cycleId: Sha256Schema,
  remainingReconcileAttempts: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 2 })),
})
const validHints = Schema.is(
  Schema.Array(UtcSourceTimestampSchema).check(Schema.isMinLength(1), Schema.isMaxLength(maximumOrderPageHints)),
)
const recoveryDelayMs = 1_000
export const brokerObservationMaximumRecoveryDelayMs = 8_000
const maximumTrackedUnavailablePolls = 16
export const unavailableRecoveryDelayMs = (consecutiveUnavailablePolls: number): number => {
  if (!Number.isSafeInteger(consecutiveUnavailablePolls) || consecutiveUnavailablePolls <= 1) return recoveryDelayMs
  const shift = Math.min(consecutiveUnavailablePolls - 1, 10)
  return Math.min(brokerObservationMaximumRecoveryDelayMs, recoveryDelayMs * 2 ** shift)
}
export const coalescingDelayMs = 100
export const brokerObservationMaximumQuotaWaitRetries = 2
export const brokerProtectionWaitMaximumAttempts = (operationTimeoutMs: number): number =>
  Math.max(1, Math.ceil(operationTimeoutMs / recoveryDelayMs) + 2)
export const brokerSourceProjectionContract = 'bayn.broker-source-projection.v1'
// Explicit intervals override the finite handler retry policy. Accepted notifications must survive a database
// outage without recording a terminal run result; leave attempt and duration limits unset for idempotent writes.
const persistenceRunOptions = { initialRetryInterval: 50, maxRetryInterval: 1_000 }
const BudgetDeadlineSchema = Schema.Int.check(
  Schema.isGreaterThanOrEqualTo(0),
  Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER),
)
export const brokerObservationJsonSerde = restate.serde.json.schema<unknown>({})
const BindingSchema = Schema.Struct({ sourceRevision: GitSourceRevisionSchema })
const RefreshSchema = Schema.Struct({
  ...BindingSchema.fields,
  cycleId: Schema.optionalKey(Sha256Schema),
  supersededSnapshotHash: Schema.optionalKey(Sha256Schema),
  forceRefresh: Schema.optionalKey(Schema.Boolean),
  consistencyNotBeforeMs: Schema.optionalKey(BudgetDeadlineSchema),
})
const TickSchema = Schema.Struct({
  sourceRevision: GitSourceRevisionSchema,
  epoch: Schema.Int.check(Schema.isGreaterThan(0)),
  sequence: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
})
const FreshnessSchema = Schema.Union([
  TickSchema,
  Schema.Struct({ ...BindingSchema.fields, rejectedSnapshotHash: Sha256Schema }),
])
const PreviousOwnerSchema = Schema.Struct({
  ...TickSchema.fields,
  lastSnapshotHash: Schema.optionalKey(Sha256Schema),
})
const InitialSourceEventReceiptSchema = Schema.Struct({
  eventId: Sha256Schema,
})
const DeferredProtectionProjectReceiptSchema = Schema.Struct({
  eventId: Sha256Schema,
  protectionWaitAttempt: Schema.Int.check(Schema.isGreaterThan(0)),
  protectionWaitDeadlineMs: BudgetDeadlineSchema,
})
const SourceEventReceiptSchema = Schema.Union([InitialSourceEventReceiptSchema, DeferredProtectionProjectReceiptSchema])
const ReceiptSchema = Schema.Union([
  InitialSourceEventReceiptSchema,
  Schema.Struct({
    eventId: Sha256Schema,
    activityEvidence: Sha256Schema,
  }),
  Schema.Struct({
    eventId: Sha256Schema,
    activityEvent: Schema.Literal(true),
  }),
])
const ActivityEvidenceStateSchema = Schema.Struct({
  snapshotHash: Sha256Schema,
  activityEvidence: Sha256Schema,
})
export interface BrokerObservationOwnerContext {
  readonly pendingNotificationId: string | undefined
  readonly quotaWaitRetries: number
  readonly maximumQuotaWaitRetries: number
}

export type BrokerObservationOwnerEvent =
  | { readonly type: 'RECONCILE'; readonly notificationId: string }
  | { readonly type: 'FRESHNESS_DUE' }
  | { readonly type: 'MUTATION_REFRESH' }
  | { readonly type: 'START_ACTIVATE' }
  | { readonly type: 'START_CAPTURE' }
  | { readonly type: 'POLL_PUBLISHED' }
  | { readonly type: 'QUOTA_WAIT'; readonly allowInlineSleep: boolean }
  | { readonly type: 'POLL_UNAVAILABLE' }

export const brokerObservationOwnerMachine = setup({
  types: {
    context: {} as BrokerObservationOwnerContext,
    events: {} as BrokerObservationOwnerEvent,
  },
  guards: {
    hasNoPendingNotification: ({ context }) => context.pendingNotificationId === undefined,
    canRetryQuotaWaitInline: ({ context, event }) =>
      event.type === 'QUOTA_WAIT' &&
      event.allowInlineSleep &&
      context.quotaWaitRetries < context.maximumQuotaWaitRetries,
  },
  actions: {
    setPendingNotification: assign(({ event }) =>
      event.type === 'RECONCILE'
        ? {
            pendingNotificationId: event.notificationId,
            quotaWaitRetries: 0,
          }
        : {},
    ),
    clearNotifications: assign({
      pendingNotificationId: () => undefined,
      quotaWaitRetries: () => 0,
    }),
    incrementQuotaWaitRetries: assign({
      quotaWaitRetries: ({ context }) => context.quotaWaitRetries + 1,
    }),
    resetQuotaRetries: assign({
      quotaWaitRetries: () => 0,
    }),
  },
}).createMachine({
  id: 'brokerObservationOwner',
  initial: 'Idle',
  context: {
    pendingNotificationId: undefined,
    quotaWaitRetries: 0,
    maximumQuotaWaitRetries: brokerObservationMaximumQuotaWaitRetries,
  },
  states: {
    Idle: {
      on: {
        RECONCILE: { target: 'CaptureScheduled', actions: 'setPendingNotification' },
        FRESHNESS_DUE: { target: 'CaptureScheduled', actions: 'clearNotifications' },
        MUTATION_REFRESH: { target: 'CaptureScheduled', actions: 'clearNotifications' },
        START_ACTIVATE: { target: 'Capturing', actions: 'resetQuotaRetries' },
      },
    },
    CaptureScheduled: {
      on: {
        RECONCILE: [
          { guard: 'hasNoPendingNotification', target: 'CaptureScheduled', actions: 'setPendingNotification' },
          { target: 'CaptureScheduled' },
        ],
        MUTATION_REFRESH: { target: 'CaptureScheduled', actions: 'clearNotifications' },
        START_CAPTURE: { target: 'Capturing', actions: 'resetQuotaRetries' },
        START_ACTIVATE: { target: 'Capturing', actions: 'resetQuotaRetries' },
      },
    },
    Capturing: {
      on: {
        QUOTA_WAIT: [
          { guard: 'canRetryQuotaWaitInline', target: 'Capturing', actions: 'incrementQuotaWaitRetries' },
          { target: 'QuotaBackoff', actions: 'resetQuotaRetries' },
        ],
        POLL_PUBLISHED: { target: 'Idle', actions: 'clearNotifications' },
        POLL_UNAVAILABLE: { target: 'CaptureScheduled', actions: 'resetQuotaRetries' },
      },
    },
    QuotaBackoff: {
      on: {
        RECONCILE: [
          { guard: 'hasNoPendingNotification', target: 'QuotaBackoff', actions: 'setPendingNotification' },
          { target: 'QuotaBackoff' },
        ],
        MUTATION_REFRESH: { target: 'QuotaBackoff', actions: 'clearNotifications' },
        START_CAPTURE: { target: 'Capturing', actions: 'resetQuotaRetries' },
        START_ACTIVATE: { target: 'Capturing', actions: 'resetQuotaRetries' },
      },
    },
  },
})

type BrokerObservationOwnerSnapshot = SnapshotFrom<typeof brokerObservationOwnerMachine>

const reconstituteOwnerSnapshot = (current: State | null): BrokerObservationOwnerSnapshot =>
  brokerObservationOwnerMachine.resolveState({
    value:
      current === null || !current.captureScheduled
        ? 'Idle'
        : current.nextCaptureNotBeforeMs > 0
          ? 'QuotaBackoff'
          : 'CaptureScheduled',
    context: {
      pendingNotificationId: current?.pendingNotificationId,
      quotaWaitRetries: 0,
      maximumQuotaWaitRetries: brokerObservationMaximumQuotaWaitRetries,
    },
  })
export const BrokerObservationOwnerStateSchema = Schema.Struct({
  ...TickSchema.fields,
  captureScheduled: Schema.Boolean,
  nextCaptureNotBeforeMs: BudgetDeadlineSchema,
  pendingNotificationId: Schema.optionalKey(Sha256Schema),
  lastSnapshotHash: Schema.optionalKey(Sha256Schema),
  lastObservedAt: Schema.optionalKey(UtcInstantSchema),
})
type State = typeof BrokerObservationOwnerStateSchema.Type
type Tick = typeof TickSchema.Type

export type BrokerObservationPoll = (
  | {
      readonly _tag: 'Published'
      readonly snapshotHash: string
      readonly observedAt: string
      readonly activityEvidence?: string
      readonly orderPageHints?: readonly string[]
    }
  | { readonly _tag: 'Invalidated' }
  | { readonly _tag: 'QuotaWait' }
  | {
      readonly _tag: 'Unavailable'
      readonly captureNotStarted?: { readonly reason: 'ExpiredUnusedTicket'; readonly expiredByMs: number }
    }
) & { readonly nextPollNotBeforeMs: number }

export interface ProtectionReleaseProbeResult {
  readonly proof?: ProtectionReleaseReference
  readonly nextPollNotBeforeMs?: number
}

export interface PendingProtectionReleaseProbeResult extends ProtectionReleaseProbeResult {
  readonly cycleId?: string
}

export interface BrokerObservationRuntime {
  readonly verifyNotification: (
    candidate: unknown,
    nowMs: number,
  ) => Result.Result<BrokerNotification, BrokerNotificationError>
  readonly activate: (signal: AbortSignal, nextPollNotBeforeMs: number) => Promise<void>
  readonly recordNotification: (
    signal: AbortSignal,
    notification: BrokerNotification,
  ) => Promise<{ readonly covered: boolean }>
  readonly isNotificationCovered: (signal: AbortSignal, eventId: string) => Promise<boolean>
  readonly isSourceNotificationCovered: (signal: AbortSignal, snapshotHash: string, eventId: string) => Promise<boolean>
  readonly isActivityEventCovered?: (
    signal: AbortSignal,
    snapshotHash: string,
    eventId: string,
    activityEvidence: string,
  ) => Promise<boolean>
  readonly isMutationRefreshCovered?: (signal: AbortSignal, snapshotHash: string) => Promise<boolean>
  readonly isSnapshotAvailable?: (signal: AbortSignal, snapshotHash: string) => Promise<boolean>
  readonly isActivityHeartbeatCovered: (
    signal: AbortSignal,
    snapshotHash: string,
    activityEvidence: string,
  ) => Promise<boolean>
  readonly project: (
    signal: AbortSignal,
    eventId: string,
    allowProtectionWait?: boolean,
  ) => Promise<BrokerSourceProjectionAttempt>
  readonly invalidate: (signal: AbortSignal) => Promise<void>
  readonly probeProtection: (
    signal: AbortSignal,
    cycleId: string,
    claimId: string,
  ) => Promise<ProtectionReleaseProbeResult | undefined>
  readonly probePendingProtection?: (
    signal: AbortSignal,
    claimId: string,
  ) => Promise<PendingProtectionReleaseProbeResult | undefined>
  readonly poll: (
    signal: AbortSignal,
    reservation: {
      readonly captureId: string
      readonly handoff?: boolean
      readonly orderPageHints?: readonly string[]
    },
  ) => Promise<{
    readonly poll: BrokerObservationPoll
    readonly startedAtMs: number
    readonly completedAtMs: number
  }>
}
export interface BrokerObservationOwnerConfig {
  readonly servicePrefix?: string
  readonly controllerKey: string
  readonly sourceRevision: string
  readonly maxAgeMs: number
  readonly freshnessLeadMs: number
  readonly operationTimeoutMs: number
}
const decode = <A>(schema: Schema.Codec<A>, value: unknown): A => {
  const decoded = Schema.decodeUnknownResult(schema, strictParseOptions)(value)
  if (Result.isFailure(decoded)) throw new restate.TerminalError('broker observation command failed validation')
  return decoded.success
}

export const makeBaynBrokerObservations = (
  config: BrokerObservationOwnerConfig,
  runtime: BrokerObservationRuntime,
  hooks: readonly restate.HooksProvider[] = [],
  transportClock: Pick<Clock.Clock, 'currentTimeMillisUnsafe'> = Clock.Clock.defaultValue(),
) => {
  const verifyKey = (ctx: Pick<restate.ObjectSharedContext, 'key'>) => {
    if (ctx.key !== config.controllerKey) throw new restate.TerminalError('broker observation account binding mismatch')
  }
  const read = async (ctx: restate.ObjectSharedContext): Promise<State | null> => {
    const stored = await ctx.get<unknown>(key)
    return stored === null ? null : decode(BrokerObservationOwnerStateSchema, stored)
  }
  const readActivityEvidence = async (
    ctx: restate.ObjectSharedContext,
  ): Promise<typeof ActivityEvidenceStateSchema.Type | null> => {
    const stored = await ctx.get<unknown>(activityEvidenceKey)
    return stored === null ? null : decode(ActivityEvidenceStateSchema, stored)
  }
  const matches = (state: State | null, request: typeof FreshnessSchema.Type): state is State =>
    state !== null &&
    request.sourceRevision === config.sourceRevision &&
    state.sourceRevision === config.sourceRevision &&
    ('rejectedSnapshotHash' in request
      ? request.rejectedSnapshotHash === state.lastSnapshotHash
      : request.epoch === state.epoch && request.sequence === state.sequence)
  // Compute delayed-send intervals from the journaled Restate clock so replay never drifts on wall-clock jumps.
  const schedule = async (ctx: restate.ObjectContext, method: 'capture' | 'freshness', state: State, dueAt: number) => {
    const nowMs = await ctx.date.now()
    return ctx.genericSend({
      service: executionServiceName('observations', config.servicePrefix),
      method,
      key: ctx.key,
      parameter: { sourceRevision: state.sourceRevision, epoch: state.epoch, sequence: state.sequence },
      inputSerde: brokerObservationJsonSerde,
      delay: { milliseconds: Math.max(0, dueAt - nowMs) },
      idempotencyKey: `broker-observations:${method}:${state.sourceRevision}:${state.epoch}:${state.sequence}`,
    })
  }
  const settleProtectionProbe = (
    ctx: restate.ObjectContext,
    currentState: State,
    probe: ProtectionReleaseProbeResult | null,
    threw: boolean,
  ): {
    readonly state: State
    readonly probe: ProtectionReleaseProbeResult | null
    readonly threw: boolean
  } => {
    let state = currentState
    const nextPollNotBeforeMs = probe?.nextPollNotBeforeMs
    if (
      nextPollNotBeforeMs !== undefined &&
      Number.isSafeInteger(nextPollNotBeforeMs) &&
      nextPollNotBeforeMs > state.nextCaptureNotBeforeMs
    ) {
      state = { ...state, nextCaptureNotBeforeMs: nextPollNotBeforeMs }
      ctx.set(key, state)
    }
    const proof = probe?.proof
    if (proof !== undefined)
      ctx.genericSend({
        service: executionServiceName('controller', config.servicePrefix),
        method: 'wake',
        key: ctx.key,
        parameter: {
          schemaVersion: 'bayn.execution-wakeup.v1',
          _tag: 'ProtectionRelease',
          sourceRevision: state.sourceRevision,
          eventId: proof.proofId,
          ...proof,
        } satisfies ExecutionWakeup,
        inputSerde: brokerObservationJsonSerde,
        idempotencyKey: `broker-protection-proof:${proof.proofId}`,
      })
    return { state, probe, threw }
  }
  const runProtectionProbe = async (
    ctx: restate.ObjectContext,
    currentState: State,
    cycleId: string,
    claimId: string,
  ): Promise<{
    readonly state: State
    readonly probe: ProtectionReleaseProbeResult | null
    readonly threw: boolean
  }> => {
    const request = ctx.request()
    let probe: ProtectionReleaseProbeResult | null = null
    let threw = false
    try {
      probe = await ctx.run(
        'read and record exact protective release',
        async () => (await runtime.probeProtection(request.attemptCompletedSignal, cycleId, claimId)) ?? null,
        { maxRetryAttempts: 2, initialRetryInterval: 75 },
      )
    } catch (cause: unknown) {
      threw = true
      // Restate wraps exhausted finite-retry `ctx.run` errors in a 500 TerminalError;
      // fall through to the next complete broker capture except on explicit 4xx errors.
      if (cause instanceof restate.TerminalError && cause.code >= 400 && cause.code < 500) throw cause
      const errorMessage = cause instanceof Error ? cause.message : String(cause)
      ctx.console.warn('Protective release read failed before the next complete broker capture', {
        cycleId,
        captureId: claimId,
        errorMessage,
      })
    }
    return settleProtectionProbe(ctx, currentState, probe, threw)
  }
  const runPendingProtectionProbe = async (
    ctx: restate.ObjectContext,
    currentState: State,
    claimId: string,
    probePending: NonNullable<BrokerObservationRuntime['probePendingProtection']>,
  ): Promise<{
    readonly state: State
    readonly probe: PendingProtectionReleaseProbeResult | null
    readonly threw: boolean
  }> => {
    const request = ctx.request()
    let probe: PendingProtectionReleaseProbeResult | null = null
    let threw = false
    try {
      probe = await ctx.run(
        'read and record pending protective release',
        async () => (await probePending(request.attemptCompletedSignal, claimId)) ?? null,
        { maxRetryAttempts: 2, initialRetryInterval: 75 },
      )
    } catch (cause: unknown) {
      threw = true
      if (cause instanceof restate.TerminalError && cause.code >= 400 && cause.code < 500) throw cause
      const errorMessage = cause instanceof Error ? cause.message : String(cause)
      ctx.console.warn('Pending protective release read failed before the next complete broker capture', {
        captureId: claimId,
        errorMessage,
      })
    }
    return settleProtectionProbe(ctx, currentState, probe, threw)
  }
  const sample = async (
    ctx: restate.ObjectContext,
    initialSnapshot: BrokerObservationOwnerSnapshot,
    reason: 'handoff' | 'activate' | 'refresh',
  ): Promise<{ readonly poll: BrokerObservationPoll; readonly snapshot: BrokerObservationOwnerSnapshot }> => {
    const request = ctx.request()
    // Cursor timestamps only schedule fresh GETs. Retain them across failed cuts and revision
    // handoffs separately from the snapshot and its readiness, which must both be re-established.
    const stored = await ctx.get<unknown>(orderPageHintsKey)
    const orderPageHints = validHints(stored) ? stored : undefined
    if (stored !== null && orderPageHints === undefined) {
      ctx.console.warn('Discarding invalid broker page hints and rereading history from the head')
      ctx.clear(orderPageHintsKey)
    }
    let handoff = reason === 'handoff'
    let ownerSnapshot = initialSnapshot
    while (true) {
      let sampled: Awaited<ReturnType<BrokerObservationRuntime['poll']>>
      try {
        sampled = await ctx.run(
          'capture and publish broker observation',
          () =>
            runtime.poll(request.attemptCompletedSignal, {
              captureId: request.id,
              handoff,
              ...(orderPageHints === undefined ? {} : { orderPageHints }),
            }),
          { maxRetryAttempts: 0 },
        )
      } catch (cause: unknown) {
        // Restate converts exhausted finite-retry `ctx.run` failures into a 500 TerminalError.
        // Preserve recovery/requeue for exhausted transient dependency failures; only rethrow
        // explicit 4xx contract/authorization TerminalErrors.
        if (cause instanceof restate.TerminalError && cause.code >= 400 && cause.code < 500) throw cause
        const errorMessage = cause instanceof Error ? cause.message : String(cause)
        ctx.console.warn('Broker observation capture failed before publication; the durable claim retains quota', {
          captureId: request.id,
          reason,
          errorMessage,
        })
        return {
          poll: { _tag: 'Unavailable', nextPollNotBeforeMs: 0 },
          snapshot: getNextSnapshot(brokerObservationOwnerMachine, ownerSnapshot, { type: 'POLL_UNAVAILABLE' }),
        }
      }
      if (sampled.poll._tag === 'Published') {
        const next = sampled.poll.orderPageHints
        if (validHints(next)) {
          if (next.length !== orderPageHints?.length || next.some((value, i) => value !== orderPageHints[i]))
            ctx.set(orderPageHintsKey, next)
        } else if (orderPageHints !== undefined) ctx.clear(orderPageHintsKey)
        return {
          poll: sampled.poll,
          snapshot: getNextSnapshot(brokerObservationOwnerMachine, ownerSnapshot, { type: 'POLL_PUBLISHED' }),
        }
      }
      if (sampled.poll._tag === 'QuotaWait') {
        const nextSnapshot = getNextSnapshot(brokerObservationOwnerMachine, ownerSnapshot, {
          type: 'QUOTA_WAIT',
          allowInlineSleep: reason !== 'refresh',
        })
        if (nextSnapshot.matches('QuotaBackoff')) {
          return { poll: sampled.poll, snapshot: nextSnapshot }
        }
        ownerSnapshot = nextSnapshot
        handoff = false
        await ctx.sleep({ milliseconds: Math.max(0, sampled.poll.nextPollNotBeforeMs - sampled.completedAtMs) })
        continue
      }
      return {
        poll: sampled.poll,
        snapshot: getNextSnapshot(brokerObservationOwnerMachine, ownerSnapshot, { type: 'POLL_UNAVAILABLE' }),
      }
    }
  }
  const publish = async (
    ctx: restate.ObjectContext,
    binding: Tick,
    poll: BrokerObservationPoll,
    afterSample: BrokerObservationOwnerSnapshot,
    retainedSnapshot?: { readonly lastSnapshotHash: string; readonly lastObservedAt?: string },
  ): Promise<State> => {
    const now = await ctx.date.now()
    const captureScheduled = !afterSample.matches('Idle')
    const pendingNotificationId = afterSample.context.pendingNotificationId
    const state: State = {
      ...binding,
      captureScheduled,
      nextCaptureNotBeforeMs: poll.nextPollNotBeforeMs,
      ...(pendingNotificationId === undefined ? {} : { pendingNotificationId }),
      ...(poll._tag === 'Published'
        ? { lastSnapshotHash: poll.snapshotHash, lastObservedAt: poll.observedAt }
        : retainedSnapshot === undefined
          ? {}
          : {
              lastSnapshotHash: retainedSnapshot.lastSnapshotHash,
              ...(retainedSnapshot.lastObservedAt === undefined
                ? {}
                : { lastObservedAt: retainedSnapshot.lastObservedAt }),
            }),
    }
    ctx.set(key, state)
    if (poll._tag === 'Published' && poll.activityEvidence !== undefined) {
      ctx.set(
        activityEvidenceKey,
        decode(ActivityEvidenceStateSchema, {
          snapshotHash: poll.snapshotHash,
          activityEvidence: poll.activityEvidence,
        }),
      )
    } else {
      ctx.clear(activityEvidenceKey)
    }
    if (poll._tag === 'Published') {
      ctx.clear(consecutiveUnavailableKey)
      ctx.clear(pendingProtectionKey)
      ctx.genericSend({
        service: executionServiceName('controller', config.servicePrefix),
        method: 'wake',
        key: ctx.key,
        parameter: {
          schemaVersion: 'bayn.execution-wakeup.v1',
          _tag: 'BrokerObservation',
          sourceRevision: state.sourceRevision,
          eventId: poll.snapshotHash,
          snapshotHash: poll.snapshotHash,
          observedAt: poll.observedAt,
        } satisfies ExecutionWakeup,
        inputSerde: brokerObservationJsonSerde,
        idempotencyKey: `broker-observation:${state.sourceRevision}:${poll.snapshotHash}`,
      })
      // Websocket order events do not cover cash, fees, or historical corrections.
      // Start their completeness refresh before the canonical observation expires.
      const pollObservedAtMs = parseUtcMillis(poll.observedAt)
      await schedule(
        ctx,
        'freshness',
        state,
        pollObservedAtMs === undefined
          ? now
          : Math.max(now, pollObservedAtMs + config.maxAgeMs - config.freshnessLeadMs),
      )
    } else {
      let delayMs = poll._tag === 'Invalidated' ? mutationConsistencyDelayMs : recoveryDelayMs
      if (poll._tag === 'Unavailable') {
        const storedUnavailable = await ctx.get<unknown>(consecutiveUnavailableKey)
        const previousUnavailable =
          typeof storedUnavailable === 'number' && Number.isSafeInteger(storedUnavailable) && storedUnavailable > 0
            ? storedUnavailable
            : 0
        const nextUnavailable = Math.min(previousUnavailable + 1, maximumTrackedUnavailablePolls)
        ctx.set(consecutiveUnavailableKey, nextUnavailable)
        delayMs = unavailableRecoveryDelayMs(nextUnavailable)
      } else {
        ctx.clear(consecutiveUnavailableKey)
      }
      const dueAt =
        poll._tag === 'QuotaWait' && poll.nextPollNotBeforeMs > now
          ? poll.nextPollNotBeforeMs
          : Math.max(now + delayMs, poll.nextPollNotBeforeMs)
      await schedule(ctx, 'capture', state, dueAt)
    }
    return state
  }
  return restate.object({
    name: executionServiceName('observations', config.servicePrefix),
    metadata: {
      'bayn.source-revision': config.sourceRevision,
      'bayn.broker-identity-hash': config.controllerKey,
    },
    handlers: {
      notify: restate.handlers.object.shared(
        { ingressPrivate: false, idempotencyRetention: { days: 7 }, journalRetention: 0 },
        async (ctx: restate.ObjectSharedContext, candidate: unknown) => {
          verifyKey(ctx)
          const verified = await ctx.run('verify broker notification', async () => {
            const result = runtime.verifyNotification(candidate, transportClock.currentTimeMillisUnsafe())
            return Result.isFailure(result)
              ? { accepted: false as const, reason: result.failure.reason }
              : { accepted: true as const, notification: result.success }
          })
          if (!verified.accepted)
            throw new restate.TerminalError(`broker notification rejected: ${verified.reason}`, { errorCode: 400 })
          const notification = verified.notification
          if (notification.session.sourceRevision !== config.sourceRevision)
            throw new restate.TerminalError('broker notification source revision mismatch', { errorCode: 409 })
          const signal = ctx.request().attemptCompletedSignal
          await ctx.run(
            'record verified broker notification',
            () => runtime.recordNotification(signal, notification),
            persistenceRunOptions,
          )
          ctx.genericSend({
            service: executionServiceName('projector', config.servicePrefix),
            method: 'project',
            key: ctx.key,
            parameter: { eventId: notification.eventId },
            inputSerde: brokerObservationJsonSerde,
            idempotencyKey: `broker-source-project:${notification.eventId}`,
          })
          return {
            accepted: true,
            eventId: notification.eventId,
            sourceRevision: config.sourceRevision,
            projectionContract: brokerSourceProjectionContract,
          }
        },
      ),
      reconcile: restate.handlers.object.exclusive(
        { ingressPrivate: true, idempotencyRetention: { days: 7 }, journalRetention: 0 },
        async (ctx: restate.ObjectContext, candidate: unknown) => {
          verifyKey(ctx)
          const receipt = decode(ReceiptSchema, candidate)
          let current = await read(ctx)
          if (current === null || current.sourceRevision !== config.sourceRevision) return
          const signal = ctx.request().attemptCompletedSignal
          if (!('activityEvidence' in receipt) && !('activityEvent' in receipt)) {
            const storedPending = await ctx.get<unknown>(pendingProtectionKey)
            const pending =
              storedPending === null
                ? null
                : Schema.decodeUnknownOption(PendingProtectionReleaseSchema, strictParseOptions)(storedPending)
            if (pending !== null && pending._tag === 'Some') {
              const probed = await runProtectionProbe(
                ctx,
                current,
                pending.value.cycleId,
                `${ctx.request().id}:reconcile`,
              )
              current = probed.state
              if (probed.threw || probed.probe !== null || pending.value.remainingReconcileAttempts <= 1) {
                ctx.clear(pendingProtectionKey)
              } else {
                ctx.set(pendingProtectionKey, {
                  cycleId: pending.value.cycleId,
                  remainingReconcileAttempts: pending.value.remainingReconcileAttempts - 1,
                })
              }
            } else if (storedPending !== null) {
              ctx.clear(pendingProtectionKey)
            }
          }
          // Reconcile and capture are exclusive. All queued receipts precede the next claim.
          // PostgreSQL invalidates its generation if a new source event lands during capture.
          if (current.pendingNotificationId !== undefined) return
          const ownerBefore = reconstituteOwnerSnapshot(current)
          if (!current.captureScheduled && current.lastSnapshotHash !== undefined) {
            const snapshotHash = current.lastSnapshotHash
            if ('activityEvidence' in receipt) {
              const coveredEvidence = await readActivityEvidence(ctx)
              if (
                coveredEvidence !== null &&
                coveredEvidence.snapshotHash === snapshotHash &&
                coveredEvidence.activityEvidence === receipt.activityEvidence
              ) {
                const activityEvidence = receipt.activityEvidence
                const covered = await ctx.run(
                  'verify broker observation covers activity heartbeat',
                  () => runtime.isActivityHeartbeatCovered(signal, snapshotHash, activityEvidence),
                  persistenceRunOptions,
                )
                if (covered) return
              }
            } else if ('activityEvent' in receipt) {
              const coveredEvidence = await readActivityEvidence(ctx)
              const checkActivityEventCovered = runtime.isActivityEventCovered
              if (
                checkActivityEventCovered !== undefined &&
                coveredEvidence !== null &&
                coveredEvidence.snapshotHash === snapshotHash
              ) {
                const activityEvidence = coveredEvidence.activityEvidence
                const covered = await ctx.run(
                  'verify broker observation covers activity event',
                  () => checkActivityEventCovered(signal, snapshotHash, receipt.eventId, activityEvidence),
                  persistenceRunOptions,
                )
                if (covered) return
              }
            } else {
              const covered = await ctx.run(
                'verify broker observation covers source notification',
                () => runtime.isSourceNotificationCovered(signal, snapshotHash, receipt.eventId),
                persistenceRunOptions,
              )
              if (covered) return
            }
          }
          await ctx.run(
            'invalidate broker observation after source event',
            () => runtime.invalidate(signal),
            persistenceRunOptions,
          )
          const ownerAfter = getNextSnapshot(brokerObservationOwnerMachine, ownerBefore, {
            type: 'RECONCILE',
            notificationId: receipt.eventId,
          })
          const state: State = {
            sourceRevision: current.sourceRevision,
            epoch: current.epoch,
            sequence: current.captureScheduled ? current.sequence : current.sequence + 1,
            captureScheduled: !ownerAfter.matches('Idle'),
            nextCaptureNotBeforeMs: current.nextCaptureNotBeforeMs,
            ...(ownerAfter.context.pendingNotificationId === undefined
              ? {}
              : { pendingNotificationId: ownerAfter.context.pendingNotificationId }),
          }
          ctx.set(key, state)
          ctx.clear(activityEvidenceKey)
          if (current.captureScheduled) return
          await schedule(
            ctx,
            'capture',
            state,
            Math.max((await ctx.date.now()) + coalescingDelayMs, state.nextCaptureNotBeforeMs),
          )
        },
      ),
      refresh: restate.handlers.object.exclusive(
        { ingressPrivate: true },
        async (ctx: restate.ObjectContext, candidate: unknown) => {
          verifyKey(ctx)
          const binding = decode(RefreshSchema, candidate)
          if (binding.sourceRevision !== config.sourceRevision) return
          const current = await read(ctx)
          if (current === null || current.sourceRevision !== config.sourceRevision) return
          const request = ctx.request()
          const checkMutationRefreshCovered = runtime.isMutationRefreshCovered
          if (
            binding.forceRefresh !== true &&
            current.pendingNotificationId === undefined &&
            current.lastSnapshotHash !== undefined &&
            binding.supersededSnapshotHash !== current.lastSnapshotHash &&
            checkMutationRefreshCovered !== undefined
          ) {
            const snapshotHash = current.lastSnapshotHash
            const covered = await ctx.run(
              'verify broker observation covers mutation refresh',
              () => checkMutationRefreshCovered(request.attemptCompletedSignal, snapshotHash),
              persistenceRunOptions,
            )
            if (covered) {
              ctx.clear(pendingProtectionKey)
              return
            }
          }
          const ownerAfter = getNextSnapshot(brokerObservationOwnerMachine, reconstituteOwnerSnapshot(current), {
            type: 'MUTATION_REFRESH',
          })
          const receivedAt = await ctx.date.now()
          const remainingConsistencyDelayMs =
            binding.consistencyNotBeforeMs === undefined
              ? 0
              : Math.min(mutationConsistencyDelayMs, Math.max(0, binding.consistencyNotBeforeMs - receivedAt))
          const nextCaptureNotBeforeMs = Math.max(
            current.nextCaptureNotBeforeMs,
            remainingConsistencyDelayMs > 0 ? receivedAt + remainingConsistencyDelayMs : 0,
          )
          await ctx.run(
            'invalidate broker observation after execution mutation',
            () => runtime.invalidate(request.attemptCompletedSignal),
            persistenceRunOptions,
          )
          let state: State = {
            sourceRevision: current.sourceRevision,
            epoch: current.epoch,
            sequence: current.sequence + 1,
            captureScheduled: !ownerAfter.matches('Idle'),
            nextCaptureNotBeforeMs,
            ...(ownerAfter.context.pendingNotificationId === undefined
              ? {}
              : { pendingNotificationId: ownerAfter.context.pendingNotificationId }),
          }
          ctx.set(key, state)
          ctx.clear(activityEvidenceKey)
          const cycleId = binding.cycleId
          if (cycleId !== undefined) {
            const probed = await runProtectionProbe(ctx, state, cycleId, request.id)
            state = probed.state
            if (!probed.threw && probed.probe === null) {
              ctx.set(pendingProtectionKey, { cycleId, remainingReconcileAttempts: 2 })
            } else {
              ctx.clear(pendingProtectionKey)
            }
          } else {
            ctx.clear(pendingProtectionKey)
          }
          await schedule(
            ctx,
            'capture',
            state,
            Math.max(
              receivedAt + Math.max(coalescingDelayMs, remainingConsistencyDelayMs),
              state.nextCaptureNotBeforeMs,
            ),
          )
        },
      ),
      activate: restate.handlers.object.exclusive(
        { ingressPrivate: true },
        async (ctx: restate.ObjectContext, candidate: unknown) => {
          verifyKey(ctx)
          const request = decode(BindingSchema, candidate)
          if (request.sourceRevision !== config.sourceRevision)
            throw new restate.TerminalError('broker observation activation revision mismatch')
          const current = await read(ctx)
          // One-way handover of the previous owner; no old handler or polling implementation is retained.
          const storedPrevious = current === null ? await ctx.get<unknown>(previousKey) : null
          const previous = storedPrevious === null ? null : decode(PreviousOwnerSchema, storedPrevious)
          const handoff = current?.sourceRevision !== config.sourceRevision
          if (handoff) {
            const storedBudget = await ctx.get<unknown>(budgetKey)
            const nextPollNotBeforeMs = Math.max(
              current?.nextCaptureNotBeforeMs ?? 0,
              storedBudget === null ? 0 : decode(BudgetDeadlineSchema, storedBudget),
            )
            const signal = ctx.request().attemptCompletedSignal
            await ctx.run(
              'activate broker observation projection',
              () => runtime.activate(signal, nextPollNotBeforeMs),
              { maxRetryAttempts: 0 },
            )
            ctx.clear(budgetKey)
            ctx.clear(activityEvidenceKey)
            ctx.clear(pendingProtectionKey)
            ctx.clear(consecutiveUnavailableKey)
            ctx.clear('dirty-requeue')
          } else if (
            current !== null &&
            !current.captureScheduled &&
            current.lastSnapshotHash !== undefined &&
            runtime.isSnapshotAvailable !== undefined
          ) {
            const snapshotHash = current.lastSnapshotHash
            const checkSnapshotAvailable = runtime.isSnapshotAvailable
            const signal = ctx.request().attemptCompletedSignal
            const available = await ctx.run(
              'verify current broker observation cut',
              () => checkSnapshotAvailable(signal, snapshotHash),
              persistenceRunOptions,
            )
            if (available) {
              ctx.clear(previousKey)
              return current
            }
          }
          const ownerStarted = getNextSnapshot(
            brokerObservationOwnerMachine,
            reconstituteOwnerSnapshot(handoff ? null : current),
            { type: 'START_ACTIVATE' },
          )
          const binding: Tick = {
            sourceRevision: config.sourceRevision,
            epoch:
              current?.sourceRevision === config.sourceRevision
                ? current.epoch
                : (current?.epoch ?? previous?.epoch ?? 0) + 1,
            sequence: (current?.sequence ?? previous?.sequence ?? 0) + 1,
          }
          const { poll, snapshot: afterSample } = await sample(ctx, ownerStarted, handoff ? 'handoff' : 'activate')
          const state = await publish(ctx, binding, poll, afterSample)
          ctx.clear(previousKey)
          return state
        },
      ),
      capture: restate.handlers.object.exclusive(
        { ingressPrivate: true },
        async (ctx: restate.ObjectContext, candidate: unknown) => {
          verifyKey(ctx)
          const tick = decode(TickSchema, candidate)
          const current = await read(ctx)
          if (!matches(current, tick) || !current.captureScheduled) return
          const ownerStarted = getNextSnapshot(brokerObservationOwnerMachine, reconstituteOwnerSnapshot(current), {
            type: 'START_CAPTURE',
          })
          const { poll, snapshot: afterSample } = await sample(ctx, ownerStarted, 'refresh')
          const retainedSnapshot =
            current.lastSnapshotHash === undefined
              ? undefined
              : {
                  lastSnapshotHash: current.lastSnapshotHash,
                  ...(current.lastObservedAt === undefined ? {} : { lastObservedAt: current.lastObservedAt }),
                }
          await publish(ctx, { ...tick, sequence: tick.sequence + 1 }, poll, afterSample, retainedSnapshot)
        },
      ),
      freshness: restate.handlers.object.exclusive(
        { ingressPrivate: true },
        async (ctx: restate.ObjectContext, candidate: unknown) => {
          verifyKey(ctx)
          const request = decode(FreshnessSchema, candidate)
          const current = await read(ctx)
          // A rejected publication can bring forward only its own timer. Keep the quota and any in-flight capture.
          if (!matches(current, request) || current.captureScheduled) return
          const ownerAfter = getNextSnapshot(brokerObservationOwnerMachine, reconstituteOwnerSnapshot(current), {
            type: 'FRESHNESS_DUE',
          })
          let state: State = {
            ...current,
            sequence: current.sequence + 1,
            captureScheduled: !ownerAfter.matches('Idle'),
          }
          ctx.set(key, state)
          ctx.clear(activityEvidenceKey)
          if ('rejectedSnapshotHash' in request && runtime.probePendingProtection !== undefined) {
            const probed = await runPendingProtectionProbe(
              ctx,
              state,
              `${ctx.request().id}:freshness`,
              runtime.probePendingProtection,
            )
            state = probed.state
            if (
              !probed.threw &&
              probed.probe !== null &&
              probed.probe.proof === undefined &&
              probed.probe.nextPollNotBeforeMs === undefined &&
              probed.probe.cycleId !== undefined
            ) {
              ctx.set(pendingProtectionKey, { cycleId: probed.probe.cycleId, remainingReconcileAttempts: 2 })
            } else if (probed.threw || probed.probe !== null) {
              ctx.clear(pendingProtectionKey)
            }
          }
          await schedule(ctx, 'capture', state, Math.max(await ctx.date.now(), state.nextCaptureNotBeforeMs))
        },
      ),
      status: restate.handlers.object.shared(
        { ingressPrivate: true },
        async (ctx: restate.ObjectSharedContext, _candidate: unknown) => {
          verifyKey(ctx)
          return read(ctx)
        },
      ),
    },
    options: {
      ingressPrivate: false,
      enableLazyState: false,
      hooks: [...hooks],
      retryPolicy: { maxAttempts: 3, onMaxAttempts: 'pause', initialInterval: 1_000, maxInterval: 10_000 },
      inactivityTimeout: { milliseconds: config.operationTimeoutMs * 2 },
      abortTimeout: { milliseconds: config.operationTimeoutMs * 3 },
    },
  })
}

export const makeBaynBrokerSourceProjector = (
  config: BrokerObservationOwnerConfig,
  runtime: Pick<BrokerObservationRuntime, 'isNotificationCovered' | 'project'>,
  hooks: readonly restate.HooksProvider[] = [],
) => {
  const verifyKey = (ctx: Pick<restate.ObjectSharedContext, 'key'>) => {
    if (ctx.key !== config.controllerKey) throw new restate.TerminalError('broker projector account binding mismatch')
  }
  return restate.object({
    name: executionServiceName('projector', config.servicePrefix),
    metadata: {
      'bayn.source-revision': config.sourceRevision,
      'bayn.broker-identity-hash': config.controllerKey,
    },
    handlers: {
      // This object is independent of the snapshot owner so slow provider reads cannot block ordered source evidence.
      project: restate.handlers.object.exclusive(
        { ingressPrivate: true, idempotencyRetention: { days: 7 } },
        async (ctx: restate.ObjectContext, candidate: unknown) => {
          verifyKey(ctx)
          const receipt = decode(SourceEventReceiptSchema, candidate)
          const signal = ctx.request().attemptCompletedSignal
          const maximumAttempts = brokerProtectionWaitMaximumAttempts(config.operationTimeoutMs)
          const attempt = 'protectionWaitAttempt' in receipt ? receipt.protectionWaitAttempt : 0
          let projection: BrokerSourceProjectionAttempt
          if (attempt === 0) {
            projection = await ctx.run(
              'project durable broker source event',
              () => runtime.project(signal, receipt.eventId),
              persistenceRunOptions,
            )
          } else {
            const nowMs = await ctx.date.now()
            const deadlineMs = 'protectionWaitDeadlineMs' in receipt ? receipt.protectionWaitDeadlineMs : nowMs
            const allowProtectionWait = attempt < maximumAttempts && nowMs < deadlineMs
            projection = await ctx.run(
              `resolve broker protection binding ${attempt}`,
              () => runtime.project(signal, receipt.eventId, allowProtectionWait),
              persistenceRunOptions,
            )
            if (!allowProtectionWait && projection._tag === 'AwaitingProtection') {
              throw new restate.TerminalError('broker protection binding exceeded its original recovery deadline')
            }
          }
          if (projection._tag === 'AwaitingProtection') {
            // Release the exclusive projector lock instead of sleeping inline so other symbols' trade updates
            // project immediately while this order waits for parent/child protection binding.
            if (attempt === 0) {
              ctx.genericSend({
                service: executionServiceName('observations', config.servicePrefix),
                method: 'reconcile',
                key: ctx.key,
                parameter: { eventId: receipt.eventId },
                inputSerde: brokerObservationJsonSerde,
                idempotencyKey: `broker-source-reconcile:${receipt.eventId}`,
              })
            }
            const nowMs = await ctx.date.now()
            const deadlineMs =
              'protectionWaitDeadlineMs' in receipt
                ? receipt.protectionWaitDeadlineMs
                : (() => {
                    const parsedDeadlineMs = parseUtcMillis(projection.deadlineAt)
                    return parsedDeadlineMs !== undefined
                      ? Math.min(parsedDeadlineMs, nowMs + config.operationTimeoutMs)
                      : nowMs
                  })()
            const nextAttempt = attempt + 1
            const remaining = Math.max(0, deadlineMs - nowMs)
            const delayMs = remaining > 0 && nextAttempt < maximumAttempts ? Math.min(recoveryDelayMs, remaining) : 0
            ctx.genericSend({
              service: executionServiceName('projector', config.servicePrefix),
              method: 'project',
              key: ctx.key,
              parameter: {
                eventId: receipt.eventId,
                protectionWaitAttempt: nextAttempt,
                protectionWaitDeadlineMs: deadlineMs,
              },
              inputSerde: brokerObservationJsonSerde,
              delay: { milliseconds: delayMs },
              idempotencyKey: `broker-source-project-protection:${receipt.eventId}:${nextAttempt}`,
            })
            return projection
          }
          if (projection._tag === 'CanonicallyCovered') return projection
          const covered = await ctx.run(
            'check canonical broker source coverage',
            () => runtime.isNotificationCovered(signal, receipt.eventId),
            persistenceRunOptions,
          )
          if (projection._tag === 'Projected')
            ctx.genericSend({
              service: executionServiceName('controller', config.servicePrefix),
              method: 'wake',
              key: ctx.key,
              parameter: {
                schemaVersion: 'bayn.execution-wakeup.v1',
                _tag: 'BrokerEvent',
                sourceRevision: config.sourceRevision,
                eventId: projection.eventId,
                observedAt: projection.observedAt,
              } satisfies ExecutionWakeup,
              inputSerde: brokerObservationJsonSerde,
              idempotencyKey: `broker-source-wake:${projection.eventId}`,
            })
          if (!covered)
            ctx.genericSend({
              service: executionServiceName('observations', config.servicePrefix),
              method: 'reconcile',
              key: ctx.key,
              parameter: { eventId: projection.eventId },
              inputSerde: brokerObservationJsonSerde,
              idempotencyKey: `broker-source-reconcile:${projection.eventId}`,
            })
          return projection
        },
      ),
    },
    options: {
      ingressPrivate: true,
      enableLazyState: false,
      hooks: [...hooks],
      retryPolicy: { maxAttempts: 3, onMaxAttempts: 'pause', initialInterval: 1_000, maxInterval: 10_000 },
      inactivityTimeout: { milliseconds: config.operationTimeoutMs * 2 },
      abortTimeout: { milliseconds: config.operationTimeoutMs * 3 },
    },
  })
}

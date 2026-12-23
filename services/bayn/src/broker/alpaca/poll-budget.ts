import { Clock, Effect, Ref } from 'effect'
import { HttpClient, type HttpClientResponse } from 'effect/http'
import { assign, getNextSnapshot, initialTransition, setup, type SnapshotFrom } from 'xstate'

const accountLimit = 200
const minimumRequestCostMs = 600
export const brokerObservationQuotaWindowMs = 60_000
// The account, positions, open orders and canceled root always cost four requests.
// A second protected position needs its root and possibly an omitted held stop.
export const protectionReleaseReadCount = (concurrent: boolean) => (concurrent ? 6 : 4)

export interface ProtectionReadAllowance {
  readonly expiresAtMs: number
  readonly requestCostMs: number
}

export interface QuotaHeadroom {
  readonly resetAtMs: number
  readonly expiresAtMs: number
  readonly limit: number
  readonly remaining: number
  readonly requestCostMs: number
}

export interface QuotaObservation {
  readonly nowMs: number
  readonly status: number
  readonly reportedLimit: number | undefined
  readonly remaining: number | undefined
  readonly windowEndsAtMs: number
  readonly retryAtMs: number
  readonly requestCostMs: number
}

export const mergeQuotaHeadroom = (
  prior: QuotaHeadroom | undefined,
  observation: QuotaObservation,
): QuotaHeadroom | undefined => {
  const { nowMs, status, reportedLimit, remaining, windowEndsAtMs, retryAtMs, requestCostMs } = observation
  const attested =
    status >= 200 &&
    status < 300 &&
    retryAtMs <= nowMs &&
    reportedLimit !== undefined &&
    reportedLimit > 0 &&
    remaining !== undefined &&
    remaining <= reportedLimit
  if (!attested) return prior
  const expiresAtMs = nowMs + brokerObservationQuotaWindowMs
  if (prior === undefined || prior.expiresAtMs <= nowMs || (windowEndsAtMs > 0 && windowEndsAtMs > prior.resetAtMs)) {
    return {
      resetAtMs: windowEndsAtMs,
      expiresAtMs,
      limit: reportedLimit,
      remaining,
      requestCostMs,
    }
  }
  if (windowEndsAtMs > 0 && prior.resetAtMs > 0 && windowEndsAtMs < prior.resetAtMs) {
    return prior
  }
  return {
    resetAtMs: Math.max(prior.resetAtMs, windowEndsAtMs),
    expiresAtMs: prior.expiresAtMs,
    limit: Math.max(prior.limit, reportedLimit),
    remaining: Math.min(prior.remaining, remaining),
    requestCostMs: Math.max(prior.requestCostMs, requestCostMs),
  }
}

type QuotaBudgetContext = {
  readonly windowId: number
  readonly quotaResetAtMs: number
  readonly nextPollAtMs: number
  readonly headroom: QuotaHeadroom | undefined
}

type QuotaBudgetEvent =
  | {
      readonly type: 'BEGIN_CAPTURE'
      readonly nowMs: number
      readonly nextWindowId: number
    }
  | {
      readonly type: 'RESERVE'
      readonly nowMs: number
      readonly nextWindowId: number
      readonly pacedUntilMs: number
    }
  | {
      readonly type: 'OBSERVE'
      readonly windowId: number
      readonly observation: QuotaObservation
      readonly quotaResetAtMs: number
      readonly pacedUntilMs: number
    }
  | {
      readonly type: 'EXTERNAL_BACKOFF'
      readonly nowMs: number
      readonly quotaResetAtMs: number
    }

const observedResetDeadline = (context: QuotaBudgetContext, event: Extract<QuotaBudgetEvent, { type: 'OBSERVE' }>) =>
  Math.max(context.quotaResetAtMs, event.quotaResetAtMs)

export const brokerQuotaBudgetMachine = setup({
  types: { context: {} as QuotaBudgetContext, events: {} as QuotaBudgetEvent },
  guards: {
    isNextPollReached: ({ context, event }) =>
      event.type === 'BEGIN_CAPTURE' && event.nowMs >= Math.max(context.nextPollAtMs, context.quotaResetAtMs),
    isQuotaResetReached: ({ context, event }) => event.type === 'RESERVE' && event.nowMs >= context.quotaResetAtMs,
    isStaleWindow: ({ context, event }) => event.type === 'OBSERVE' && event.windowId !== context.windowId,
    isObservationExhausted: ({ context, event }) =>
      event.type === 'OBSERVE' && observedResetDeadline(context, event) > event.observation.nowMs,
    isObservationPaced: ({ context, event }) =>
      event.type === 'OBSERVE' &&
      Math.max(event.pacedUntilMs, observedResetDeadline(context, event)) > event.observation.nowMs,
    isExternalExhausted: ({ context, event }) =>
      event.type === 'EXTERNAL_BACKOFF' && Math.max(context.quotaResetAtMs, event.quotaResetAtMs) > event.nowMs,
  },
  actions: {
    openFreshCapture: assign({
      windowId: ({ context, event }) => (event.type === 'BEGIN_CAPTURE' ? event.nextWindowId : context.windowId),
      quotaResetAtMs: () => 0,
      nextPollAtMs: ({ context, event }) => (event.type === 'BEGIN_CAPTURE' ? event.nowMs : context.nextPollAtMs),
      headroom: () => undefined,
    }),
    chargeRequest: assign({
      nextPollAtMs: ({ context, event }) => (event.type === 'RESERVE' ? event.pacedUntilMs : context.nextPollAtMs),
    }),
    reopenAfterQuotaReset: assign({
      windowId: ({ context, event }) => (event.type === 'RESERVE' ? event.nextWindowId : context.windowId),
      quotaResetAtMs: () => 0,
      nextPollAtMs: ({ context, event }) => (event.type === 'RESERVE' ? event.pacedUntilMs : context.nextPollAtMs),
      headroom: () => undefined,
    }),
    applyObservation: assign({
      quotaResetAtMs: ({ context, event }) =>
        event.type === 'OBSERVE' ? observedResetDeadline(context, event) : context.quotaResetAtMs,
      nextPollAtMs: ({ context, event }) =>
        event.type === 'OBSERVE'
          ? Math.max(event.pacedUntilMs, observedResetDeadline(context, event))
          : context.nextPollAtMs,
      headroom: ({ context, event }) =>
        event.type === 'OBSERVE' ? mergeQuotaHeadroom(context.headroom, event.observation) : context.headroom,
    }),
    applyExternalBackoff: assign({
      quotaResetAtMs: ({ context, event }) =>
        event.type === 'EXTERNAL_BACKOFF'
          ? Math.max(context.quotaResetAtMs, event.quotaResetAtMs)
          : context.quotaResetAtMs,
      nextPollAtMs: ({ context, event }) =>
        event.type === 'EXTERNAL_BACKOFF'
          ? Math.max(context.nextPollAtMs, context.quotaResetAtMs, event.quotaResetAtMs)
          : context.nextPollAtMs,
      headroom: () => undefined,
    }),
  },
}).createMachine({
  id: 'brokerQuotaBudget',
  context: { windowId: 0, quotaResetAtMs: 0, nextPollAtMs: 0, headroom: undefined },
  initial: 'OpenWindow',
  states: {
    OpenWindow: {
      on: {
        BEGIN_CAPTURE: { target: 'OpenWindow', actions: 'openFreshCapture' },
        RESERVE: { target: 'CapturePaced', actions: 'chargeRequest' },
        OBSERVE: [
          { guard: 'isStaleWindow', target: 'OpenWindow' },
          { guard: 'isObservationExhausted', target: 'QuotaExhausted', actions: 'applyObservation' },
          { guard: 'isObservationPaced', target: 'CapturePaced', actions: 'applyObservation' },
          { target: 'OpenWindow', actions: 'applyObservation' },
        ],
        EXTERNAL_BACKOFF: { guard: 'isExternalExhausted', target: 'QuotaExhausted', actions: 'applyExternalBackoff' },
      },
    },
    CapturePaced: {
      on: {
        BEGIN_CAPTURE: { guard: 'isNextPollReached', target: 'OpenWindow', actions: 'openFreshCapture' },
        RESERVE: { target: 'CapturePaced', actions: 'chargeRequest' },
        OBSERVE: [
          { guard: 'isStaleWindow', target: 'CapturePaced' },
          { guard: 'isObservationExhausted', target: 'QuotaExhausted', actions: 'applyObservation' },
          { guard: 'isObservationPaced', target: 'CapturePaced', actions: 'applyObservation' },
          { target: 'OpenWindow', actions: 'applyObservation' },
        ],
        EXTERNAL_BACKOFF: { guard: 'isExternalExhausted', target: 'QuotaExhausted', actions: 'applyExternalBackoff' },
      },
    },
    QuotaExhausted: {
      on: {
        BEGIN_CAPTURE: { guard: 'isNextPollReached', target: 'OpenWindow', actions: 'openFreshCapture' },
        RESERVE: { guard: 'isQuotaResetReached', target: 'CapturePaced', actions: 'reopenAfterQuotaReset' },
        OBSERVE: [
          { guard: 'isStaleWindow', target: 'QuotaExhausted' },
          { guard: 'isObservationExhausted', target: 'QuotaExhausted', actions: 'applyObservation' },
          { guard: 'isObservationPaced', target: 'CapturePaced', actions: 'applyObservation' },
          { target: 'OpenWindow', actions: 'applyObservation' },
        ],
        EXTERNAL_BACKOFF: { guard: 'isExternalExhausted', target: 'QuotaExhausted', actions: 'applyExternalBackoff' },
      },
    },
  },
})

interface PollBudgetState {
  readonly snapshot: SnapshotFrom<typeof brokerQuotaBudgetMachine>
  readonly scheduledStartAtMs: number
  readonly requests: number
  readonly requestCostMs: number
  readonly limit: number
  readonly quotaResponses: number
}

const nextPollAt = (current: PollBudgetState): number =>
  Math.max(
    current.scheduledStartAtMs + current.requests * current.requestCostMs,
    current.snapshot.context.quotaResetAtMs,
  )

const integer = (value: string | undefined): number | undefined => {
  if (value === undefined || !/^\d+$/.test(value)) return undefined
  const parsed = Number(value)
  return Number.isSafeInteger(parsed) ? parsed : undefined
}

// Canonical Bayn UTC instants require four-digit years (0000..9999); reject out-of-range provider headers.
const maxCanonicalUtcEpochMillis = Date.UTC(9999, 11, 31, 23, 59, 59, 999)

const canonicalEpochMillis = (millis: number): number =>
  Number.isSafeInteger(millis) && millis >= 0 && millis <= maxCanonicalUtcEpochMillis ? millis : 0

const resetTime = (value: string | undefined): number => {
  if (value === undefined) return 0
  const seconds = integer(value)
  return canonicalEpochMillis(seconds === undefined ? Date.parse(value) : seconds * 1_000)
}

const retryAfterTime = (value: string | undefined, now: number): number => {
  const seconds = integer(value)
  return seconds === undefined ? resetTime(value) : canonicalEpochMillis(now + seconds * 1_000)
}

export const brokerReadBackoffUntil = (response: HttpClientResponse.HttpClientResponse, now: number) => {
  const retryAt = retryAfterTime(response.headers['retry-after'], now)
  const resetAt = resetTime(response.headers['x-ratelimit-reset'])
  const deadline = Math.max(retryAt, resetAt)
  if (response.status === 429) return deadline > now ? deadline : now + brokerObservationQuotaWindowMs
  return retryAt > now ? retryAt : 0
}

export const makeBrokerObservationBudget = Effect.gen(function* () {
  const initialNow = yield* Clock.currentTimeMillis
  const initialSnapshot = getNextSnapshot(brokerQuotaBudgetMachine, initialTransition(brokerQuotaBudgetMachine)[0], {
    type: 'BEGIN_CAPTURE',
    nowMs: initialNow,
    nextWindowId: 0,
  })
  const state = yield* Ref.make<PollBudgetState>({
    snapshot: initialSnapshot,
    scheduledStartAtMs: initialNow,
    requests: 0,
    requestCostMs: minimumRequestCostMs,
    limit: accountLimit,
    quotaResponses: 0,
  })
  const reserve = Effect.gen(function* () {
    while (true) {
      const now = yield* Clock.currentTimeMillis
      const result = yield* Ref.modify(state, (current) => {
        const quotaResetAtMs = current.snapshot.context.quotaResetAtMs
        if (quotaResetAtMs > now)
          return [{ delayMs: quotaResetAtMs - now, windowId: current.snapshot.context.windowId }, current]
        const reopening = quotaResetAtMs > 0
        const scheduledStartAtMs = reopening ? Math.max(now, nextPollAt(current)) : current.scheduledStartAtMs
        const requests = reopening ? 1 : current.requests + 1
        const nextWindowId = reopening ? current.snapshot.context.windowId + 1 : current.snapshot.context.windowId
        const pacedUntilMs = scheduledStartAtMs + requests * current.requestCostMs
        const nextSnapshot = getNextSnapshot(brokerQuotaBudgetMachine, current.snapshot, {
          type: 'RESERVE',
          nowMs: now,
          nextWindowId,
          pacedUntilMs,
        })
        return [
          { delayMs: 0, windowId: nextSnapshot.context.windowId },
          {
            ...current,
            snapshot: nextSnapshot,
            scheduledStartAtMs,
            requests,
            quotaResponses: reopening ? 0 : current.quotaResponses,
          },
        ]
      })
      if (result.delayMs === 0) return result.windowId
      yield* Effect.sleep(result.delayMs)
    }
  })
  const parseResponseQuota = (response: HttpClientResponse.HttpClientResponse, now: number) => {
    const reportedLimit = integer(response.headers['x-ratelimit-limit'])
    const remaining = integer(response.headers['x-ratelimit-remaining'])
    const windowEndsAtMs = resetTime(response.headers['x-ratelimit-reset'])
    const retryAtMs = retryAfterTime(response.headers['retry-after'], now)
    const resetAtMs = Math.max(windowEndsAtMs, retryAtMs)
    return { reportedLimit, remaining, windowEndsAtMs, retryAtMs, resetAtMs }
  }
  const observe = (response: HttpClientResponse.HttpClientResponse, windowId: number) =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis
      const { reportedLimit, remaining, windowEndsAtMs, retryAtMs, resetAtMs } = parseResponseQuota(response, now)
      yield* Ref.update(state, (current) => {
        if (windowId !== current.snapshot.context.windowId) return current
        const limit = reportedLimit === undefined || reportedLimit === 0 ? current.limit : reportedLimit
        const requestCostMs = Math.max(minimumRequestCostMs, Math.ceil((brokerObservationQuotaWindowMs * 2) / limit))
        const depleted =
          response.status === 429 || (remaining !== undefined && remaining <= Math.max(1, Math.floor(limit / 4)))
        const attested =
          response.status >= 200 &&
          response.status < 300 &&
          retryAtMs <= now &&
          reportedLimit !== undefined &&
          reportedLimit > 0 &&
          remaining !== undefined &&
          remaining <= reportedLimit
        const quotaResetAtMs = Math.max(
          retryAtMs,
          depleted ? (resetAtMs > now ? resetAtMs : now + brokerObservationQuotaWindowMs) : 0,
        )
        const pacedUntilMs = current.scheduledStartAtMs + current.requests * requestCostMs
        const nextSnapshot = getNextSnapshot(brokerQuotaBudgetMachine, current.snapshot, {
          type: 'OBSERVE',
          windowId,
          observation: {
            nowMs: now,
            status: response.status,
            reportedLimit,
            remaining,
            windowEndsAtMs,
            retryAtMs,
            requestCostMs,
          },
          quotaResetAtMs,
          pacedUntilMs,
        })
        return {
          ...current,
          snapshot: nextSnapshot,
          limit,
          requestCostMs,
          quotaResponses: current.quotaResponses + (attested ? 1 : 0),
        }
      })
    })
  const observeExternal = (response: HttpClientResponse.HttpClientResponse) =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis
      const { reportedLimit, remaining, retryAtMs, resetAtMs } = parseResponseQuota(response, now)
      yield* Ref.update(state, (current) => {
        const limit = reportedLimit === undefined || reportedLimit === 0 ? current.limit : reportedLimit
        const depleted =
          response.status === 429 || (remaining !== undefined && remaining <= Math.max(1, Math.floor(limit / 4)))
        const quotaResetAtMs = Math.max(
          retryAtMs,
          depleted ? (resetAtMs > now ? resetAtMs : now + brokerObservationQuotaWindowMs) : 0,
        )
        if (quotaResetAtMs <= now) return current
        const nextSnapshot = getNextSnapshot(brokerQuotaBudgetMachine, current.snapshot, {
          type: 'EXTERNAL_BACKOFF',
          nowMs: now,
          quotaResetAtMs,
        })
        return {
          ...current,
          snapshot: nextSnapshot,
          limit,
          requestCostMs: Math.max(minimumRequestCostMs, Math.ceil((brokerObservationQuotaWindowMs * 2) / limit)),
        }
      })
    })
  return {
    beginCapture: Effect.gen(function* () {
      while (true) {
        const now = yield* Clock.currentTimeMillis
        const delayMs = yield* Ref.modify(state, (current) => {
          const pollNotBefore = nextPollAt(current)
          if (pollNotBefore > now) return [pollNotBefore - now, current]
          const nextSnapshot = getNextSnapshot(brokerQuotaBudgetMachine, current.snapshot, {
            type: 'BEGIN_CAPTURE',
            nowMs: now,
            nextWindowId: current.snapshot.context.windowId + 1,
          })
          return [
            0,
            {
              ...current,
              snapshot: nextSnapshot,
              scheduledStartAtMs: now,
              requests: 0,
              quotaResponses: 0,
            },
          ]
        })
        if (delayMs === 0) return
        yield* Effect.sleep(delayMs)
      }
    }),
    decorate: (client: HttpClient.HttpClient): HttpClient.HttpClient =>
      HttpClient.transform(client, (response) =>
        reserve.pipe(Effect.flatMap((windowId) => response.pipe(Effect.tap((res) => observe(res, windowId))))),
      ),
    observeExternal,
    nextPollNotBeforeMs: Effect.map(Ref.get(state), nextPollAt),
    protectionReadAllowance: Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis
      const current = yield* Ref.get(state)
      const { headroom, quotaResetAtMs } = current.snapshot.context
      if (
        headroom === undefined ||
        quotaResetAtMs > now ||
        headroom.expiresAtMs <= now ||
        headroom.remaining - (current.requests - current.quotaResponses) - protectionReleaseReadCount(true) <
          Math.ceil(headroom.limit / 4)
      )
        return undefined
      return {
        expiresAtMs: headroom.expiresAtMs,
        requestCostMs: headroom.requestCostMs,
      } satisfies ProtectionReadAllowance
    }),
  }
})

import { Clock, Effect, Ref } from 'effect'
import { HttpClient, type HttpClientResponse } from 'effect/http'

import { maximumRetainedProtections } from '../../execution/protection-close-basis'

const accountLimit = 200
const minimumRequestCostMs = 300
export const brokerObservationQuotaWindowMs = 60_000

const baseRequestCostMs = (limit: number): number =>
  Math.max(minimumRequestCostMs, Math.ceil(brokerObservationQuotaWindowMs / limit))

export const computePollRequestCostMs = (input: {
  readonly limit: number
  readonly remaining: number | undefined
  readonly windowEndsAtMs?: number | undefined
  readonly nowMs: number
  readonly depleted: boolean
}): number => {
  const baseCostMs = baseRequestCostMs(input.limit)
  if (input.depleted || input.remaining === undefined || input.remaining <= 0) return baseCostMs
  const remainingWindowMs =
    input.windowEndsAtMs !== undefined && input.windowEndsAtMs > input.nowMs
      ? Math.min(brokerObservationQuotaWindowMs, input.windowEndsAtMs - input.nowMs)
      : undefined
  if (remainingWindowMs !== undefined) {
    return Math.max(baseCostMs, Math.ceil(remainingWindowMs / input.remaining))
  }
  return input.remaining > Math.floor(input.limit / 2)
    ? baseCostMs
    : Math.max(baseCostMs, Math.ceil(brokerObservationQuotaWindowMs / input.remaining))
}
// The account, positions, open orders and canceled root always cost four requests.
// Each retained bracket needs a nested root and possibly an omitted held stop.
export const protectionReleaseReadCount = (retainedCount: number) => {
  if (!Number.isInteger(retainedCount) || retainedCount < 0 || retainedCount > maximumRetainedProtections)
    throw new RangeError('Invalid retained protection count')
  return 4 + 2 * retainedCount
}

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

interface PollBudgetState {
  readonly windowId: number
  readonly quotaResetAtMs: number
  readonly headroom: QuotaHeadroom | undefined
  readonly scheduledStartAtMs: number
  readonly requests: number
  readonly requestCostMs: number
  readonly limit: number
  readonly quotaResponses: number
}

const nextPollAt = (current: PollBudgetState): number =>
  Math.max(current.scheduledStartAtMs + current.requests * current.requestCostMs, current.quotaResetAtMs)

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

/** Returns a monotonic cooldown deadline when an entry-asset response hits a retry-after gate or 25% reserve floor. */
export const entryAssetReserveCooldownUntil = (
  response: HttpClientResponse.HttpClientResponse,
  now: number,
): number => {
  if (response.status === 429) return brokerReadBackoffUntil(response, now)
  const retryAt = retryAfterTime(response.headers['retry-after'], now)
  const resetAt = resetTime(response.headers['x-ratelimit-reset'])
  const remaining = integer(response.headers['x-ratelimit-remaining'])
  const limit = integer(response.headers['x-ratelimit-limit'])
  const reserveFloorHit =
    remaining !== undefined &&
    (remaining === 0 || (limit !== undefined && limit > 0 && remaining <= Math.max(1, Math.floor(limit / 4))))
  if (retryAt > now) return Math.max(retryAt, reserveFloorHit ? resetAt : 0)
  return reserveFloorHit && resetAt > now ? resetAt : 0
}

export const makeBrokerObservationBudget = Effect.gen(function* () {
  const initialNow = yield* Clock.currentTimeMillis
  const state = yield* Ref.make<PollBudgetState>({
    windowId: 0,
    quotaResetAtMs: 0,
    headroom: undefined,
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
        if (current.quotaResetAtMs > now)
          return [{ delayMs: current.quotaResetAtMs - now, windowId: current.windowId }, current]
        const reopening = current.quotaResetAtMs > 0
        const scheduledStartAtMs = reopening ? Math.max(now, nextPollAt(current)) : current.scheduledStartAtMs
        const requests = reopening ? 1 : current.requests + 1
        const windowId = reopening ? current.windowId + 1 : current.windowId
        return [
          { delayMs: 0, windowId },
          {
            ...current,
            windowId,
            quotaResetAtMs: reopening ? 0 : current.quotaResetAtMs,
            headroom: reopening ? undefined : current.headroom,
            scheduledStartAtMs,
            requests,
            requestCostMs: reopening ? baseRequestCostMs(current.limit) : current.requestCostMs,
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
        if (windowId !== current.windowId) return current
        const limit = reportedLimit === undefined || reportedLimit === 0 ? current.limit : reportedLimit
        const depleted =
          response.status === 429 || (remaining !== undefined && remaining <= Math.max(1, Math.floor(limit / 4)))
        const requestCostMs =
          remaining !== undefined
            ? computePollRequestCostMs({ limit, remaining, windowEndsAtMs, nowMs: now, depleted })
            : Math.max(baseRequestCostMs(limit), current.requestCostMs)
        const attested =
          response.status >= 200 &&
          response.status < 300 &&
          retryAtMs <= now &&
          reportedLimit !== undefined &&
          reportedLimit > 0 &&
          remaining !== undefined &&
          remaining <= reportedLimit
        const observedQuotaResetAtMs = Math.max(
          retryAtMs,
          depleted ? (resetAtMs > now ? resetAtMs : now + brokerObservationQuotaWindowMs) : 0,
        )
        return {
          ...current,
          quotaResetAtMs: Math.max(current.quotaResetAtMs, observedQuotaResetAtMs),
          headroom: mergeQuotaHeadroom(current.headroom, {
            nowMs: now,
            status: response.status,
            reportedLimit,
            remaining,
            windowEndsAtMs,
            retryAtMs,
            requestCostMs,
          }),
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
        const observedQuotaResetAtMs = Math.max(
          retryAtMs,
          depleted ? (resetAtMs > now ? resetAtMs : now + brokerObservationQuotaWindowMs) : 0,
        )
        if (observedQuotaResetAtMs <= now) return current
        return {
          ...current,
          quotaResetAtMs: Math.max(current.quotaResetAtMs, observedQuotaResetAtMs),
          headroom: undefined,
          limit,
          requestCostMs: baseRequestCostMs(limit),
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
          const resetCost =
            current.quotaResetAtMs > 0 || (current.headroom !== undefined && current.headroom.expiresAtMs <= now)
          return [
            0,
            {
              ...current,
              windowId: current.windowId + 1,
              quotaResetAtMs: 0,
              headroom: undefined,
              scheduledStartAtMs: now,
              requests: 0,
              requestCostMs: resetCost ? baseRequestCostMs(current.limit) : current.requestCostMs,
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
    canSpendAdditionalReads: (readCount: number): Effect.Effect<boolean> =>
      Effect.gen(function* () {
        if (!Number.isSafeInteger(readCount) || readCount < 0) return false
        const now = yield* Clock.currentTimeMillis
        const current = yield* Ref.get(state)
        if (current.quotaResetAtMs > now) return false
        const { headroom } = current
        if (headroom === undefined || headroom.expiresAtMs <= now) return true
        const reserveFloor = Math.max(1, Math.floor(headroom.limit / 4))
        const unattested = Math.max(0, current.requests - current.quotaResponses)
        return headroom.remaining - unattested - readCount > reserveFloor
      }),
    protectionReadAllowance: Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis
      const current = yield* Ref.get(state)
      const { headroom, quotaResetAtMs } = current
      if (
        headroom === undefined ||
        quotaResetAtMs > now ||
        headroom.expiresAtMs <= now ||
        headroom.remaining -
          (current.requests - current.quotaResponses) -
          protectionReleaseReadCount(maximumRetainedProtections) <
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

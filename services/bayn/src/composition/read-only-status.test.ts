import { expect, test } from 'bun:test'

import {
  healthPassDelayMs,
  statusHealthRetryIntervalMs,
  statusReadinessDependenciesAvailable,
} from './read-only-status'
import type { RuntimeState } from '../runtime-state'
import { readyState } from '../testing/runtime-fixtures'

const healthy = readyState()
const healthIntervalMs = 30_000

test('keeps normal downward-jittered cadence for READY and broker-DEGRADED status states', () => {
  const degraded: RuntimeState = {
    ...healthy,
    status: 'DEGRADED',
    broker: {
      configured: true,
      expectedAccountId: 'status-cadence-test',
      accountId: null,
      accountBound: false,
      readAvailable: false,
      checkedAt: healthy.health.checkedAt,
      error: 'BROKER_READ_UNAVAILABLE',
      executionEligible: true,
      executionDisabledReason: null,
    },
  }

  for (const state of [healthy, degraded]) {
    expect(statusReadinessDependenciesAvailable(state)).toBe(true)
    expect(healthPassDelayMs(state, healthIntervalMs, 0)).toBe(22_500)
    expect(healthPassDelayMs(state, healthIntervalMs, 0.5)).toBe(26_250)
    expect(healthPassDelayMs(state, healthIntervalMs, 1)).toBe(30_000)
    expect(healthPassDelayMs(state, healthIntervalMs, Number.NaN)).toBe(30_000)
    expect(healthPassDelayMs(state, healthIntervalMs, 2)).toBe(30_000)
    expect(healthPassDelayMs(state, healthIntervalMs, -1)).toBe(22_500)
  }
})

for (const dependency of ['postgresql', 'tigerBeetle', 'cycle'] as const) {
  test(`uses bounded downward-jittered retry cadence when ${dependency} is unavailable`, () => {
    const state: RuntimeState = {
      ...healthy,
      status: 'DEGRADED',
      health: {
        ...healthy.health,
        dependencies: {
          ...healthy.health.dependencies,
          [dependency]: {
            status: 'UNAVAILABLE',
            checkedAt: healthy.health.checkedAt,
            error: `${dependency} failed`,
          },
        },
      },
    }

    expect(statusReadinessDependenciesAvailable(state)).toBe(false)
    expect(healthPassDelayMs(state, healthIntervalMs, 0)).toBe(3_750)
    expect(healthPassDelayMs(state, healthIntervalMs, 1)).toBe(statusHealthRetryIntervalMs)
    expect(healthPassDelayMs(state, 2_000, 1)).toBe(2_000)
  })
}

test('keeps normal cadence when startup has permanently failed', () => {
  const failed: RuntimeState = {
    ...healthy,
    status: 'FAILED',
    health: {
      ...healthy.health,
      dependencies: {
        ...healthy.health.dependencies,
        cycle: {
          status: 'UNAVAILABLE',
          checkedAt: healthy.health.checkedAt,
          error: 'cycle failed',
        },
      },
    },
  }

  expect(statusReadinessDependenciesAvailable(failed)).toBe(false)
  expect(healthPassDelayMs(failed, healthIntervalMs, 1)).toBe(healthIntervalMs)
  expect(healthPassDelayMs(failed, healthIntervalMs, 0)).toBe(22_500)
})

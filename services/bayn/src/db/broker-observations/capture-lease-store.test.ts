import { describe, expect, test } from 'bun:test'
import { Effect } from 'effect'

import { brokerObservationPostgresFixture } from '../../composition/broker-observation-postgres.test-support'
import { valkeyFixture } from '../../testing/valkey-fixture'
import { makeBrokerObservationStore } from '../broker-observations'

interface RowState {
  generation: number
  quotaGeneration: number
  available: boolean
  pollStartedAt: string | null
  completedAt: string | null
  protectionReadExpiresAtMs: number | null
  protectionReadCostMs: number | null
  nextPollNotBeforeMs: number | null
}

describe('capture lease store failed() cut timestamp preservation', () => {
  const makeHarness = (initial: RowState) => {
    const row: RowState = { ...initial }
    let lastPreserveFlags: readonly boolean[] = []
    const sql = (strings: TemplateStringsArray, ...values: readonly unknown[]) =>
      Effect.sync(() => {
        const query = strings.join('')
        if (query.includes('WITH failed AS')) {
          const ticketGeneration = Number(values[0])
          const preservePollStarted = Boolean(values[2])
          const ticketStartedAt = String(values[3])
          const preserveCompleted = Boolean(values[5])
          const expiresAtMs = values[6]
          const costMs = values[7]
          const nextPollMs = Number(values[8])
          const quotaGeneration = Number(values[11])
          lastPreserveFlags = [preservePollStarted, preserveCompleted]
          if (row.quotaGeneration === quotaGeneration) {
            if (row.generation === ticketGeneration) {
              row.available = false
              if (!preservePollStarted) row.pollStartedAt = ticketStartedAt
              if (!preserveCompleted) row.completedAt = null
            }
            row.protectionReadExpiresAtMs = typeof expiresAtMs === 'number' ? expiresAtMs : null
            row.protectionReadCostMs = typeof costMs === 'number' ? costMs : null
            row.nextPollNotBeforeMs = nextPollMs
          }
        }
        return [] as readonly unknown[]
      })
    const store = makeBrokerObservationStore(
      brokerObservationPostgresFixture(sql),
      'account-1',
      'a'.repeat(40),
      15_000,
      valkeyFixture().cache,
    )
    return {
      row,
      store,
      preserveFlags: () => lastPreserveFlags,
    }
  }

  test('fenced/raced failed() sets available=false while preserving (poll_started_at, completed_at) together as an unmodified pair', async () => {
    const harness = makeHarness({
      generation: 4,
      quotaGeneration: 4,
      available: true,
      pollStartedAt: '2026-11-09T14:30:00.000Z',
      completedAt: '2026-11-09T14:30:00.800Z',
      protectionReadExpiresAtMs: null,
      protectionReadCostMs: null,
      nextPollNotBeforeMs: null,
    })
    await Effect.runPromise(
      harness.store.failed(
        { generation: 4, startedAt: '2026-11-09T14:30:05.000Z' },
        1_794_234_606_000,
        { expiresAtMs: 1_794_234_660_000, requestCostMs: 300 },
        { preserveCutTimestamps: true },
      ),
    )
    expect(harness.preserveFlags()).toEqual([true, true])
    expect(harness.row).toEqual({
      generation: 4,
      quotaGeneration: 4,
      available: false,
      pollStartedAt: '2026-11-09T14:30:00.000Z',
      completedAt: '2026-11-09T14:30:00.800Z',
      protectionReadExpiresAtMs: 1_794_234_660_000,
      protectionReadCostMs: 300,
      nextPollNotBeforeMs: 1_794_234_606_000,
    })
  })

  test('un-fenced outage failed() clears completed_at and writes ticket.startedAt to preserve fail-closed NO_ADMISSIBLE_CUT', async () => {
    const harness = makeHarness({
      generation: 5,
      quotaGeneration: 5,
      available: true,
      pollStartedAt: '2026-11-09T14:30:00.000Z',
      completedAt: '2026-11-09T14:30:00.800Z',
      protectionReadExpiresAtMs: null,
      protectionReadCostMs: null,
      nextPollNotBeforeMs: null,
    })
    await Effect.runPromise(
      harness.store.failed({ generation: 5, startedAt: '2026-11-09T14:30:05.000Z' }, 1_794_234_606_000),
    )
    expect(harness.preserveFlags()).toEqual([false, false])
    expect(harness.row).toEqual({
      generation: 5,
      quotaGeneration: 5,
      available: false,
      pollStartedAt: '2026-11-09T14:30:05.000Z',
      completedAt: null,
      protectionReadExpiresAtMs: null,
      protectionReadCostMs: null,
      nextPollNotBeforeMs: 1_794_234_606_000,
    })
  })
})

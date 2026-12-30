import { expect, setDefaultTimeout, test } from 'bun:test'
import { PgClient } from '@effect/sql-pg'
import { Effect } from 'effect'
import { OrderSide } from '../execution/contracts'
import { describeNativeJevPostgres, seedManagedPosition } from './jev-native-postgres.test-support'
import { nativeExitPersistence } from './jev-native-exit-postgres.test-support'
import { onlyOpeningEntryFills, readOnlyOpeningEntry } from './xenon-opening'

setDefaultTimeout(30_000)

describeNativeJevPostgres((postgres) => {
  test('a late second fill preserves the original opening evidence and prevents protection cancellation', async () => {
    await postgres.runtime.runPromise(
      Effect.gen(function* () {
        const { portfolio } = yield* seedManagedPosition()
        const sql = yield* PgClient.PgClient
        const base = portfolio.exitPolicy.plans['AAPL']
        if (base?.schemaVersion !== 'bayn.jev-funded-exit-plan.v4') throw new Error('Expected a funded entry')
        const { accountId, reconciledAt } = portfolio.brokerState.reconciliation
        const openAt = new Date(Date.parse(reconciledAt) - 6 * 60_000).toISOString()
        const plan = {
          ...base,
          levels: {
            ...base.levels,
            source: { setup: 'XENON_V2D', tag: 'F3_W1A_L', targetBasis: 'PROTECTIVE_BRACKET' } as const,
            sourceStartAt: openAt,
          },
        }
        const opening = { ...portfolio, exitPolicy: { ...portfolio.exitPolicy, plans: { AAPL: plan } } }
        expect(portfolio.entryFills).toHaveLength(2)
        expect(yield* readOnlyOpeningEntry(sql, opening)).toBe(true)
        const cancel = onlyOpeningEntryFills(sql, opening)
        if (cancel === undefined) throw new Error('Expected an opening cancellation guard')
        expect(yield* sql`SELECT ${cancel} AS eligible`).toEqual([{ eligible: true }])
        const lateAt = new Date(Date.parse(reconciledAt) + 1).toISOString()
        const id = '7'.repeat(64)
        yield* sql`WITH event AS (INSERT INTO broker_events (event_id, schema_version, content_hash, event_kind, broker, account_id,
        source_event_id, source_sequence, occurred_at, observed_at) VALUES (${id}, 'bayn.paper-broker-event.v1',
        ${id}, 'FILL', 'ALPACA', ${accountId}, 'late-fill', 20, ${reconciledAt}, ${lateAt}) RETURNING event_id)
        INSERT INTO fills (event_id, account_id, schema_version, fill_id, broker_order_id, client_order_id,
        intent_id, symbol, side, quantity_atoms, price_atoms, fee_micros, source_timestamp)
        SELECT event_id, ${accountId}, 'bayn.fill.v2', 'late-fill', 'late-order', 'late-client', NULL,
        'AMZN', 'SELL', 1000000000, 100000000000, 0, ${reconciledAt.replace('Z', '000000Z')} FROM event`
        expect(yield* readOnlyOpeningEntry(sql, opening)).toBe(true)
        expect(yield* sql`SELECT ${cancel} AS eligible`).toEqual([{ eligible: false }])
        const state = opening.brokerState
        expect(
          yield* readOnlyOpeningEntry(sql, {
            ...opening,
            brokerState: { ...state, reconciliation: { ...state.reconciliation, reconciledAt: lateAt } },
          }),
        ).toBe(false)
      }),
    )
  })

  test.each([
    'fee-source',
    'recovery',
    'timed-recovery',
    'protection-committed-ack-loss',
    'protection-receipt-missing',
    'protection-native-tp-keeps-coverage',
    'protection-partial-stop-lost-receipt',
    'protection-partial-stop-lease-exhausted',
    'protection-partial-target-lost-receipt',
    'protection-partial-target-lease-exhausted',
  ])('native exit persistence: %s', (scenario) => nativeExitPersistence(postgres, scenario), 30_000)
})

describeNativeJevPostgres((postgres) => {
  test.each([OrderSide.Buy, OrderSide.Sell])(
    'partial-target %s with a canceled stop closes only the reconciled residual after a late fill',
    (side) => nativeExitPersistence(postgres, 'protection-partial-target-late-fill', side),
    30_000,
  )
  test.each([OrderSide.Buy, OrderSide.Sell])(
    'partial-stop %s cancels once and closes the reconciled residual after contention and restart',
    (side) => nativeExitPersistence(postgres, 'protection-partial-stop', side),
    30_000,
  )
  test.each([OrderSide.Buy, OrderSide.Sell])(
    'partial-stop %s sees a late disposal and refuses a lagging position at the close',
    (side) => nativeExitPersistence(postgres, 'protection-partial-stop-late-fill', side),
    30_000,
  )
  test.each([OrderSide.Buy, OrderSide.Sell])(
    'BE30 %s reserves one PATCH, proves broker lineage and protects the position after restart',
    (side) => nativeExitPersistence(postgres, 'protection-be30', side),
    30_000,
  )
}, true)

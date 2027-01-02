import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test'

import { NodeServices } from '@effect/platform-node'
import { PgClient } from '@effect/sql-pg'
import { Effect, Layer, ManagedRuntime, Redacted, Result, Schema } from 'effect'
import type { Statement } from 'effect/sql/Statement'

import {
  sourceTimestamp,
  type BrokerEventInput,
  type FillEventInput,
  type PositionEventInput,
  type PositionSnapshotInput,
} from '../broker/observations'
import { BrokerEnvironment, BrokerProvider, makeBrokerIdentity } from '../broker/identity'
import type { RuntimeConfig } from '../config/model'
import { operationalError } from '../errors'
import { BrokerAccess, noCapitalAuthority } from '../execution/authority'
import {
  AccountStatus,
  Authority,
  Broker,
  OrderSide,
  ReconciliationStatus,
  type AccountSnapshot,
  type AccountingReceipt,
} from '../execution/contracts'
import { WriterFence, WriterFenceLive } from '../execution/writer-fence'
import { canonicalHashV1Result } from '../hash'
import { Journal, type JournalService } from '../ledger'
import { baynTestPostgresUrl } from '../test-environment.test-support'
import {
  prepareClonedPostgres,
  type PostgresTestDatabase,
  type PostgresTestTemplate,
} from '../testing/postgres-template.test-support'
import { config as fixtureConfig } from '../testing/runtime-fixtures'
import { makeAccountingInterpreter } from './execution-store/accounting'
import { makeBrokerEventInterpreter } from './execution-store/broker-events'
import {
  AuthorityGenerationStore,
  BrokerEventStore,
  FillAccountingStore,
  ReconciliationStore,
  ValuationStore,
} from './execution-store/contract'
import { ExecutionStoreLive } from './execution-store'
import { PostgresClientLive } from './postgres-client'
import { postgresMigrations } from './postgres-migrations'
import { makeCycleStore } from '../cycle/store/postgres'
import { makeCycleExecutionPolicyFromModel } from '../cycle/construction'
import { makeIntradayCycleDraft } from '../cycle/runner/calendar-decisions'
import { continuousMarketHours, continuousExecutionPolicy, tradingWindow } from '../market-hours'
import { defaultJevProtocolDocument } from '../jev/protocol'

const testUrl = baynTestPostgresUrl ?? 'postgresql://bayn:bayn@127.0.0.1:5432/bayn_test'
const describePostgres = baynTestPostgresUrl === undefined ? describe.skip : describe
const accountId = 'paper-account-accounting-batch'
const openingAt = '2026-12-29T14:00:00.000Z'
const baseMs = Date.parse('2026-12-29T15:00:00.000Z')
const hash = (value: unknown): string => Result.getOrThrow(canonicalHashV1Result(value))

const makeConfig = (url: string): RuntimeConfig => ({
  ...fixtureConfig,
  operationTimeoutMs: 10_000,
  execution: {
    brokerIdentity: Result.getOrThrow(
      makeBrokerIdentity({
        schemaVersion: 'bayn.broker-identity.v2',
        provider: BrokerProvider.Alpaca,
        environment: BrokerEnvironment.Sandbox,
        accountId,
      }),
    ),
    brokerAccess: BrokerAccess.ReadOnly,
    capitalAuthority: noCapitalAuthority,
  },
  postgres: { url: Redacted.make(url), tls: false, caPath: '/unused' },
})

interface JournalControl {
  failAfterPosts: number | undefined
  postCount: number
}

const makeJournal = (control: JournalControl): JournalService => ({
  post: () =>
    Effect.gen(function* () {
      control.postCount += 1
      if (control.failAfterPosts !== undefined && control.postCount >= control.failAfterPosts) {
        return yield* operationalError({
          component: 'journal',
          operation: 'post',
          message: 'injected TigerBeetle failure',
        })
      }
    }),
  verifyAccount: () => Effect.succeed(true),
  journalAndReconcile: () => Effect.die(new Error('unexpected journalAndReconcile')),
  check: Effect.void,
  checkRun: () => Effect.void,
})

const makeRuntime = (url: string, control: JournalControl, maxConnections = 8) => {
  const config = makeConfig(url)
  return ManagedRuntime.make(
    ExecutionStoreLive(config).pipe(
      Layer.provideMerge(WriterFenceLive),
      Layer.provideMerge(Layer.succeed(Journal, makeJournal(control))),
      Layer.provideMerge(PostgresClientLive(config, { maxConnections, applicationName: 'bayn-accounting-batch-test' })),
      Layer.provide(NodeServices.layer),
    ),
  )
}

const makeAccountEvent = (
  sourceEventId: string,
  cashMicros: string,
  equityMicros: string,
  at: string,
): Extract<BrokerEventInput, { readonly _tag: 'Account' }> => {
  const account: AccountSnapshot = {
    schemaVersion: 'bayn.paper-account-snapshot.v2',
    cryptoFeeTier: null,
    accountId,
    status: AccountStatus.Active,
    currency: 'USD',
    cashMicros,
    equityMicros,
    buyingPowerMicros: equityMicros,
    observedAt: at,
  }
  return {
    _tag: 'Account',
    broker: Broker.Alpaca,
    accountId,
    sourceEventId,
    contentHash: hash({ sourceEventId, account }),
    occurredAt: at,
    observedAt: at,
    account,
  }
}

const makePositionEvent = (
  sourceHash: string,
  symbol: string,
  quantityAtoms: string,
  marketValueMicros: string,
  costBasisMicros: string,
  at: string,
): PositionEventInput => {
  const position = {
    schemaVersion: 'bayn.position.v2' as const,
    accountId,
    symbol,
    quantityAtoms,
    averageEntryPriceMicros: '100000000',
    marketPriceMicros: '100000000',
    marketValueMicros,
    unrealizedPnlMicros: (BigInt(marketValueMicros) - BigInt(costBasisMicros)).toString(),
    costBasisMicros,
    observedAt: at,
  }
  return {
    _tag: 'Position',
    broker: Broker.Alpaca,
    accountId,
    sourceEventId: `position:${sourceHash}:${at}:${symbol}`,
    contentHash: hash({ sourceHash, position }),
    occurredAt: at,
    observedAt: at,
    position,
  }
}

const makePositionSnapshot = (
  sourceHash: string,
  at: string,
  positions: readonly PositionEventInput[],
): PositionSnapshotInput => ({
  accountId,
  sourceHash,
  observedAt: at,
  positions,
})

const makeFillEvent = (
  fillId: string,
  symbol: string,
  side: OrderSide,
  quantityAtoms: string,
  priceAtoms: string,
  at: string,
  options: {
    readonly account?: string
    readonly sourceEventId?: string
    readonly feeMicros?: string
    readonly intentId?: string
    readonly sourceTs?: string
  } = {},
): FillEventInput => {
  const targetAccount = options.account ?? accountId
  const fill = {
    schemaVersion: 'bayn.fill.v2' as const,
    accountId: targetAccount,
    fillId,
    brokerOrderId: `order-${fillId}`,
    clientOrderId: `client-${fillId}`,
    ...(options.intentId === undefined ? {} : { intentId: options.intentId }),
    symbol,
    side,
    quantityAtoms,
    priceAtoms,
    feeMicros: options.feeMicros ?? '0',
    occurredAt: at,
  }
  const ts = options.sourceTs ?? Result.getOrThrow(sourceTimestamp(at))
  return {
    _tag: 'Fill',
    broker: Broker.Alpaca,
    accountId: targetAccount,
    sourceEventId: options.sourceEventId ?? `fill:${fillId}`,
    contentHash: hash({ fill, ts }),
    occurredAt: at,
    observedAt: at,
    sourceTimestamp: ts,
    fill,
  }
}

const stripRecordedAt = (receipts: readonly AccountingReceipt[]) =>
  receipts.map(({ recordedAt: _recordedAt, ...rest }) => rest)

const countBrokerEventsProbes = (node: unknown): number => {
  if (node === null || typeof node !== 'object') return 0
  const self =
    'Relation Name' in node && node['Relation Name'] === 'broker_events'
      ? 'Index Searches' in node && typeof node['Index Searches'] === 'number'
        ? node['Index Searches']
        : 'Actual Loops' in node && typeof node['Actual Loops'] === 'number'
          ? node['Actual Loops']
          : 0
      : 0
  return (
    self +
    ('Plans' in node && Array.isArray(node.Plans)
      ? node.Plans.reduce((sum: number, child: unknown) => sum + countBrokerEventsProbes(child), 0)
      : 0)
  )
}

const countBrokerFeeAccountingScans = (node: unknown): number => {
  if (node === null || typeof node !== 'object') return 0
  const self =
    'Relation Name' in node &&
    node['Relation Name'] === 'broker_fee_accounting' &&
    'Actual Loops' in node &&
    typeof node['Actual Loops'] === 'number'
      ? node['Actual Loops']
      : 0
  return (
    self +
    ('Plans' in node && Array.isArray(node.Plans)
      ? node.Plans.reduce((sum: number, child: unknown) => sum + countBrokerFeeAccountingScans(child), 0)
      : 0)
  )
}

const readSnapshotDigest = (sql: PgClient.PgClient) =>
  Effect.gen(function* () {
    const events = yield* sql`
      SELECT event_id, event_kind, source_event_id, source_sequence::text AS source_sequence, content_hash
      FROM broker_events
      ORDER BY source_sequence
    `
    const transactions = yield* sql`
      SELECT transaction_id, schema_version, broker_event_id, intent_id, symbol, side,
        quantity_atoms::text AS quantity_atoms, price_atoms::text AS price_atoms,
        notional_micros::text AS notional_micros, fee_micros::text AS fee_micros,
        cost_basis_micros::text AS cost_basis_micros, realized_pnl_micros::text AS realized_pnl_micros,
        quantity_delta_atoms::text AS quantity_delta_atoms,
        cost_basis_delta_micros::text AS cost_basis_delta_micros,
        cash_delta_micros::text AS cash_delta_micros, ledger_plan_hash, content_hash
      FROM accounting_transactions
      ORDER BY occurred_at, transaction_id COLLATE "C"
    `
    const receipts = yield* sql`
      SELECT receipt_id, schema_version, intent_id, broker_event_id,
        tigerbeetle_cluster_id::text AS tigerbeetle_cluster_id,
        tigerbeetle_ledger::integer AS tigerbeetle_ledger,
        ARRAY(SELECT v::text FROM unnest(account_ids) AS v ORDER BY v) AS account_ids,
        ARRAY(SELECT v::text FROM unnest(transfer_ids) AS v ORDER BY v) AS transfer_ids,
        debit_micros::text AS debit_micros, credit_micros::text AS credit_micros, content_hash
      FROM accounting_receipts
      ORDER BY broker_event_id COLLATE "C"
    `
    return { events, transactions, receipts }
  })

describePostgres('accounting batch store', () => {
  let template: PostgresTestTemplate
  let database: PostgresTestDatabase
  let journalControl: JournalControl
  let runtime: ReturnType<typeof makeRuntime>

  beforeAll(async () => {
    template = await prepareClonedPostgres(testUrl, async (url) => {
      const config = makeConfig(url)
      const setup = ManagedRuntime.make(PostgresClientLive(config).pipe(Layer.provide(NodeServices.layer)))
      try {
        await setup.runPromise(postgresMigrations.pipe(Effect.provide(NodeServices.layer)))
      } finally {
        await setup.dispose()
      }
    })
  }, 60_000)

  afterAll(async () => {
    await template.dispose()
  })

  beforeEach(async () => {
    journalControl = { failAfterPosts: undefined, postCount: 0 }
    database = await template.clone()
    runtime = makeRuntime(database.url, journalControl)
  })

  afterEach(async () => {
    await runtime.dispose()
    await database.dispose()
  })

  test('accounts a 10-fill batch in O(1) SQL statements without probing broker_events for accounted fills', async () => {
    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        const fence = yield* WriterFence
        const events = yield* BrokerEventStore
        const accounting = yield* FillAccountingStore

        yield* events.ingest(makeAccountEvent('batch-open', '1000000000000', '1000000000000', openingAt))

        const priorFills = Array.from({ length: 50 }, (_, index) => {
          const at = new Date(baseMs + index * 1000).toISOString()
          return makeFillEvent(
            `prior-${String(index).padStart(3, '0')}`,
            index % 2 === 0 ? 'AAPL' : 'SPY',
            OrderSide.Buy,
            '1000000000',
            '100000000000',
            at,
          )
        })
        yield* accounting.accountMany(priorFills)

        const executed: Statement<Record<string, unknown>>[] = []
        const monitored = new Proxy(sql, {
          apply(target, receiver, args) {
            const statement: Statement<Record<string, unknown>> = Reflect.apply(target, receiver, args)
            executed.push(statement)
            return statement
          },
        })
        const config = makeConfig(database.url)
        const monitoredEvents = makeBrokerEventInterpreter(monitored, fence)
        const monitoredAccounting = makeAccountingInterpreter(
          monitored,
          makeJournal(journalControl),
          config,
          monitoredEvents,
          fence,
        )

        const batchSymbols = ['AMD', 'NVDA', 'MSFT'] as const
        const batchFills = Array.from({ length: 10 }, (_, index) => {
          const at = new Date(baseMs + 100_000 + index * 1000).toISOString()
          const symbol = batchSymbols[index % batchSymbols.length]!
          const side = index < 6 ? OrderSide.Buy : OrderSide.Sell
          return makeFillEvent(
            `batch-new-${String(index).padStart(3, '0')}`,
            symbol,
            side,
            side === OrderSide.Buy ? '2000000000' : '1000000000',
            '105000000000',
            at,
          )
        })

        const receipts = yield* monitoredAccounting.accountMany(batchFills)
        expect(receipts).toHaveLength(10)

        const compiled = executed.map((statement) => statement.compile())
        const texts = compiled.map(([text]) => text.replace(/\s+/g, ' ').trim())
        const countMatching = (predicate: (text: string) => boolean) => texts.filter(predicate).length

        expect(countMatching((text) => text.includes('pg_advisory_xact_lock'))).toBe(1)
        expect(countMatching((text) => text.includes('WITH existing AS'))).toBe(1)
        expect(countMatching((text) => text.includes('INSERT INTO broker_events'))).toBe(1)
        expect(countMatching((text) => text.includes('INSERT INTO fills'))).toBe(1)
        expect(countMatching((text) => text.includes('WITH unresolved_fills AS MATERIALIZED'))).toBe(1)
        expect(countMatching((text) => text.includes("'BASE'::text AS kind"))).toBe(1)
        expect(countMatching((text) => text.includes('WITH posted_debits AS MATERIALIZED'))).toBe(1)
        expect(countMatching((text) => text.includes('FROM accounting_transactions WHERE broker_event_id'))).toBe(0)
        expect(countMatching((text) => text.includes('INSERT INTO accounting_transactions'))).toBe(1)
        expect(countMatching((text) => text.includes('INSERT INTO accounting_receipts'))).toBe(1)
        expect(countMatching((text) => text.startsWith('SELECT') && text.includes('FROM accounting_receipts'))).toBe(0)

        const unresolvedStmt = compiled.find(([text]) => text.includes('WITH unresolved_fills AS MATERIALIZED'))!
        const unresolvedExplain = yield* sql.unsafe(
          `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${unresolvedStmt[0]}`,
          unresolvedStmt[1],
        )
        const unresolvedPlans = yield* Schema.decodeUnknownEffect(
          Schema.Array(Schema.Struct({ 'QUERY PLAN': Schema.Array(Schema.Struct({ Plan: Schema.Unknown })) })),
        )(unresolvedExplain)
        expect(countBrokerEventsProbes(unresolvedPlans[0]?.['QUERY PLAN'][0]?.Plan)).toBe(0)

        const debitsStmt = compiled.find(([text]) => text.includes('WITH posted_debits AS MATERIALIZED'))!
        const debitsExplain = yield* sql.unsafe(
          `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${debitsStmt[0]}`,
          debitsStmt[1],
        )
        const debitsPlans = yield* Schema.decodeUnknownEffect(
          Schema.Array(Schema.Struct({ 'QUERY PLAN': Schema.Array(Schema.Struct({ Plan: Schema.Unknown })) })),
        )(debitsExplain)
        expect(countBrokerFeeAccountingScans(debitsPlans[0]?.['QUERY PLAN'][0]?.Plan)).toBeLessThanOrEqual(1)
      }),
    )
  })

  test('produces bit-for-bit identical events, transactions, receipts, and reconciliation vs single-fill accounting', async () => {
    const secondDb = await template.clone()
    const firstRuntime = makeRuntime(database.url, { failAfterPosts: undefined, postCount: 0 }, 1)
    const secondRuntime = makeRuntime(secondDb.url, { failAfterPosts: undefined, postCount: 0 }, 1)
    try {
      const openingCash = '1000000000000'
      const feeAt = '2026-12-29T15:00:05.000Z'
      const fills = [
        makeFillEvent('eq-1', 'SOL/USD', OrderSide.Buy, '3000000000', '100000000000', '2026-12-29T15:00:01.000Z'),
        makeFillEvent('eq-2', 'AMD', OrderSide.Buy, '4000000000', '100000000000', '2026-12-29T15:00:02.000Z'),
        makeFillEvent('eq-3', 'AMD', OrderSide.Sell, '1500000000', '110000000000', '2026-12-29T15:00:03.000Z'),
        makeFillEvent('eq-4', 'AMD', OrderSide.Sell, '2500000000', '108000000000', '2026-12-29T15:00:04.000Z'),
        makeFillEvent('eq-5', 'SOL/USD', OrderSide.Sell, '1000000000', '112000000000', feeAt),
      ]
      const endCash = (
        BigInt(openingCash) -
        300_000_000n -
        400_000_000n +
        165_000_000n +
        270_000_000n +
        112_000_000n
      ).toString()

      const runScenario = (rt: ReturnType<typeof makeRuntime>, batched: boolean) =>
        rt.runPromise(
          Effect.gen(function* () {
            const sql = yield* PgClient.PgClient
            const authority = yield* AuthorityGenerationStore
            const events = yield* BrokerEventStore
            const accounting = yield* FillAccountingStore
            const valuations = yield* ValuationStore
            const reconciliation = yield* ReconciliationStore

            yield* authority.readOrInitializeObserveAuthority({
              generationHash: hash('eq-generation'),
              maximum: Authority.Observe,
            })
            yield* events.ingest(makeAccountEvent('eq-open', openingCash, openingCash, openingAt))

            yield* sql`CREATE TEMP TABLE broker_inventory_debits (
              account_id text, symbol text, quantity_atoms numeric, cost_basis_micros numeric,
              effective_at timestamptz, posted boolean
            )`
            yield* sql`INSERT INTO broker_inventory_debits VALUES
              (${accountId}, 'SOL/USD', 1000000, 100001, ${feeAt}, true),
              (${accountId}, 'SOL/USD', 5000000000, 500000000, '2026-12-29T15:00:05.000001Z', true),
              (${accountId}, 'SOL/USD', 5000000000, 500000000, ${feeAt}, false)`
            try {
              const receipts = batched
                ? yield* accounting.accountMany(fills)
                : yield* Effect.forEach(fills, (fill) => accounting.accountMany([fill])).pipe(
                    Effect.map((groups) => groups.flat()),
                  )
              const digest = yield* readSnapshotDigest(sql)
              void receipts
              void digest
            } finally {
              yield* sql`DROP TABLE IF EXISTS pg_temp.broker_inventory_debits`
            }

            // Pin receipt recorded_at to feeAt before reconciliation so accountingHash compares deterministically.
            yield* sql`ALTER TABLE accounting_receipts DISABLE TRIGGER accounting_receipts_append_only`
            yield* sql`UPDATE accounting_receipts SET recorded_at = ${feeAt}::timestamptz`
            yield* sql`ALTER TABLE accounting_receipts ENABLE TRIGGER accounting_receipts_append_only`

            const endAccount = makeAccountEvent('eq-end', endCash, (BigInt(endCash) + 199_900_000n).toString(), feeAt)
            const accountReceipt = yield* events.ingest(endAccount)
            const posHash = hash('eq-pos')
            const posSnap = yield* events.ingestPositions(
              makePositionSnapshot(posHash, feeAt, [
                makePositionEvent(posHash, 'SOL/USD', '1999000000', '199900000', '199899999', feeAt),
              ]),
            )
            const valuation = yield* valuations.value({
              accountEventId: accountReceipt.eventId,
              positionSnapshotId: posSnap.snapshotId,
            })
            const reconciled = yield* reconciliation.reconcile(
              accountId,
              Effect.succeed({
                account: endAccount.account,
                cashReportingQuantumMicros: '1' as const,
                positions: [
                  makePositionEvent(posHash, 'SOL/USD', '1999000000', '199900000', '199899999', feeAt).position,
                ],
                positionsObservedAt: feeAt,
                positionSnapshotId: posSnap.snapshotId,
                accountEventId: accountReceipt.eventId,
                orders: [],
                ordersObservedAt: feeAt,
                fills: fills.map((e) => e.fill),
                fees: [],
                valuation,
                reconciledAt: feeAt,
                ledgerPostingRequired: false,
              }),
            )
            const digest = yield* readSnapshotDigest(sql)
            return {
              accountingHash: reconciled.persisted.accountingHash,
              expectedHash: reconciled.persisted.reconciliation.expectedHash,
              status: reconciled.persisted.reconciliation.status,
              digest,
            }
          }),
        )

      const single = await runScenario(firstRuntime, false)
      const batched = await runScenario(secondRuntime, true)
      expect(batched.digest).toEqual(single.digest)
      expect(batched.accountingHash).toBe(single.accountingHash)
      expect(batched.expectedHash).toBe(single.expectedHash)
      expect(batched.status).toBe(single.status)
    } finally {
      await firstRuntime.dispose()
      await secondRuntime.dispose()
      await secondDb.dispose()
    }
  })

  test('handles exact in-batch duplicates, mixed replay/recovery batches, and pre-ingested unaccounted fills', async () => {
    const f1 = makeFillEvent('mix-1', 'NVDA', OrderSide.Buy, '1000000000', '100000000000', '2026-12-29T15:01:01.000Z')
    const f2 = makeFillEvent('mix-2', 'NVDA', OrderSide.Buy, '1000000000', '102000000000', '2026-12-29T15:01:02.000Z')
    const f3 = makeFillEvent('mix-3', 'NVDA', OrderSide.Sell, '500000000', '105000000000', '2026-12-29T15:01:03.000Z')
    const f4 = makeFillEvent('mix-4', 'NVDA', OrderSide.Sell, '500000000', '106000000000', '2026-12-29T15:01:04.000Z')

    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        const events = yield* BrokerEventStore
        const accounting = yield* FillAccountingStore

        yield* events.ingest(makeAccountEvent('mix-open', '1000000000000', '1000000000000', openingAt))

        const dupReceipts = yield* accounting.accountMany([f1, f1])
        expect(dupReceipts).toHaveLength(2)
        expect(stripRecordedAt([dupReceipts[1]!])).toEqual(stripRecordedAt([dupReceipts[0]!]))
        expect(yield* sql`SELECT count(*)::int AS n FROM accounting_transactions`).toEqual([{ n: 1 }])

        journalControl.failAfterPosts = journalControl.postCount + 1
        const fail = yield* accounting.accountMany([f2]).pipe(Effect.flip)
        expect(fail).toMatchObject({ operation: 'account', failure: 'ledger' })
        journalControl.failAfterPosts = undefined

        yield* events.ingest(f3)

        const recovered = yield* accounting.accountMany([f1, f2, f3, f4])
        expect(recovered).toHaveLength(4)
        expect(yield* sql`SELECT count(*)::int AS n FROM fills`).toEqual([{ n: 4 }])
        expect(yield* sql`SELECT count(*)::int AS n FROM accounting_transactions`).toEqual([{ n: 4 }])
        expect(yield* sql`SELECT count(*)::int AS n FROM accounting_receipts`).toEqual([{ n: 4 }])
      }),
    )
  })

  test('enforces failure equivalence and transaction rollback across all adversarial cases', async () => {
    const f1 = makeFillEvent('adv-1', 'AAPL', OrderSide.Buy, '1000000000', '100000000000', '2026-12-29T15:02:01.000Z')
    const f2 = makeFillEvent('adv-2', 'AAPL', OrderSide.Buy, '1000000000', '100000000000', '2026-12-29T15:02:02.000Z')
    const f3 = makeFillEvent('adv-3', 'AAPL', OrderSide.Sell, '5000000000', '100000000000', '2026-12-29T15:02:03.000Z')

    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        const events = yield* BrokerEventStore
        const accounting = yield* FillAccountingStore

        yield* events.ingest(makeAccountEvent('adv-open', '1000000000000', '1000000000000', openingAt))

        const crossAccount = yield* accounting
          .accountMany([
            f1,
            makeFillEvent(
              'adv-other',
              'AAPL',
              OrderSide.Buy,
              '1000000000',
              '100000000000',
              '2026-12-29T15:02:02.000Z',
              { account: 'foreign-account' },
            ),
          ])
          .pipe(Effect.flip)
        expect(crossAccount).toMatchObject({ operation: 'account', failure: 'invariant' })

        const reusedInBatch = yield* accounting
          .accountMany([
            f1,
            makeFillEvent(
              'adv-1-mut',
              'AAPL',
              OrderSide.Buy,
              '2000000000',
              '100000000000',
              '2026-12-29T15:02:01.000Z',
              {
                sourceEventId: f1.sourceEventId,
              },
            ),
          ])
          .pipe(Effect.flip)
        expect(reusedInBatch).toMatchObject({ operation: 'ingest', failure: 'conflict' })

        const dupFillId = yield* accounting
          .accountMany([
            f1,
            makeFillEvent('adv-1', 'AAPL', OrderSide.Buy, '1000000000', '100000000000', '2026-12-29T15:02:01.000Z', {
              sourceEventId: 'fill:adv-1-alt-source',
            }),
          ])
          .pipe(Effect.flip)
        expect(dupFillId).toMatchObject({ operation: 'ingest', failure: 'conflict' })

        const outOfOrder = yield* accounting.accountMany([f2, f1]).pipe(Effect.flip)
        expect(outOfOrder).toMatchObject({ operation: 'account', failure: 'conflict' })
        expect(outOfOrder.message).toContain('a later fill was already accounted before this economic predecessor')

        const oversell = yield* accounting.accountMany([f1, f2, f3]).pipe(Effect.flip)
        expect(oversell).toMatchObject({ operation: 'account', failure: 'invariant' })
        expect(yield* sql`SELECT count(*)::int AS n FROM fills`).toEqual([{ n: 0 }])
        expect(yield* sql`SELECT count(*)::int AS n FROM accounting_transactions`).toEqual([{ n: 0 }])

        yield* events.ingest(f1)
        const missingPredecessor = yield* accounting.accountMany([f2]).pipe(Effect.flip)
        expect(missingPredecessor).toMatchObject({ operation: 'account', failure: 'conflict' })
        expect(missingPredecessor.message).toContain('an earlier fill has not been posted to TigerBeetle')

        yield* accounting.accountMany([f1])

        const reusedVsDb = yield* accounting
          .accountMany([
            makeFillEvent(
              'adv-1-alt',
              'AAPL',
              OrderSide.Buy,
              '2000000000',
              '100000000000',
              '2026-12-29T15:02:01.000Z',
              {
                sourceEventId: f1.sourceEventId,
              },
            ),
          ])
          .pipe(Effect.flip)
        expect(reusedVsDb).toMatchObject({ operation: 'ingest', failure: 'conflict' })

        const preparedSucc = makeFillEvent(
          'adv-succ',
          'MSFT',
          OrderSide.Buy,
          '1000000000',
          '100000000000',
          '2026-12-29T15:02:10.000Z',
        )
        const earlierOnSym = makeFillEvent(
          'adv-pred',
          'MSFT',
          OrderSide.Buy,
          '1000000000',
          '100000000000',
          '2026-12-29T15:02:09.000Z',
        )
        yield* accounting.accountMany([preparedSucc])
        const successorConflict = yield* accounting.accountMany([earlierOnSym]).pipe(Effect.flip)
        expect(successorConflict).toMatchObject({ operation: 'account', failure: 'conflict' })
        expect(successorConflict.message).toContain(
          'a later fill was already accounted before this economic predecessor',
        )
      }),
    )
  })

  test('commits prepared fills before unlocked TigerBeetle posting inside reconciliation.reconcile and recovers mid-batch failure', async () => {
    const f1 = makeFillEvent('rb-1', 'AMD', OrderSide.Buy, '1000000000', '100000000000', '2026-12-29T15:03:01.000Z')
    const f2 = makeFillEvent('rb-2', 'NVDA', OrderSide.Buy, '1000000000', '100000000000', '2026-12-29T15:03:02.000Z')

    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        const events = yield* BrokerEventStore
        const accounting = yield* FillAccountingStore
        const valuations = yield* ValuationStore
        const reconciliation = yield* ReconciliationStore
        const fence = yield* WriterFence

        yield* events.ingest(makeAccountEvent('rb-open', '1000000000000', '1000000000000', openingAt))

        // Verify on an independent connection during journal.post that accounting_transactions is
        // already durably committed and WriterFence is NOT held before TigerBeetle posting runs.
        let sawCommittedTxBeforePost = false
        let writerFenceFreeDuringPost = false
        const witnessJournal: JournalService = {
          ...makeJournal(journalControl),
          post: (plan) =>
            Effect.gen(function* () {
              const committedRows = yield* Effect.scoped(
                Effect.gen(function* () {
                  const observer = yield* sql.reserve
                  return yield* observer.executeValues(
                    `SELECT count(*)::int FROM accounting_transactions WHERE account_id = $1`,
                    [accountId],
                  )
                }),
              ).pipe(
                Effect.mapError((cause) =>
                  operationalError({ component: 'journal', operation: 'post', message: 'observer failed', cause }),
                ),
              )
              if (Number(committedRows[0]?.[0]) === 2) sawCommittedTxBeforePost = true
              yield* fence.check.pipe(
                Effect.tap(() =>
                  Effect.sync(() => {
                    writerFenceFreeDuringPost = true
                  }),
                ),
                Effect.mapError((cause) =>
                  operationalError({ component: 'journal', operation: 'post', message: 'fence held', cause }),
                ),
              )
              return yield* makeJournal(journalControl).post(plan)
            }),
        }
        const witnessRuntime = ManagedRuntime.make(
          ExecutionStoreLive(makeConfig(database.url)).pipe(
            Layer.provideMerge(WriterFenceLive),
            Layer.provideMerge(Layer.succeed(Journal, witnessJournal)),
            Layer.provideMerge(PostgresClientLive(makeConfig(database.url))),
            Layer.provide(NodeServices.layer),
          ),
        )
        try {
          journalControl.failAfterPosts = 2
          const failed = yield* Effect.promise(() =>
            witnessRuntime.runPromise(
              Effect.gen(function* () {
                const wEvents = yield* BrokerEventStore
                const wAccounting = yield* FillAccountingStore
                const wValuations = yield* ValuationStore
                const wReconciliation = yield* ReconciliationStore
                return yield* wReconciliation
                  .reconcile(
                    accountId,
                    Effect.gen(function* () {
                      const acc = makeAccountEvent(
                        'rb-cut',
                        '999800000000',
                        '1000000000000',
                        '2026-12-29T15:03:03.000Z',
                      )
                      const accReceipt = yield* wEvents.ingest(acc)
                      yield* wReconciliation.retainCashReporting({
                        account: acc.account,
                        accountEventId: accReceipt.eventId,
                        cashReportingQuantumMicros: '1',
                      })
                      yield* wAccounting.accountMany([f1, f2])
                      const posHash = hash('rb-pos')
                      const p1 = makePositionEvent(
                        posHash,
                        'AMD',
                        '1000000000',
                        '100000000',
                        '100000000',
                        '2026-12-29T15:03:03.000Z',
                      )
                      const p2 = makePositionEvent(
                        posHash,
                        'NVDA',
                        '1000000000',
                        '100000000',
                        '100000000',
                        '2026-12-29T15:03:03.000Z',
                      )
                      const posSnap = yield* wEvents.ingestPositions(
                        makePositionSnapshot(posHash, '2026-12-29T15:03:03.000Z', [p1, p2]),
                      )
                      const valuation = yield* wValuations.value({
                        accountEventId: accReceipt.eventId,
                        positionSnapshotId: posSnap.snapshotId,
                      })
                      return {
                        account: acc.account,
                        cashReportingQuantumMicros: '1' as const,
                        positions: [p1.position, p2.position],
                        positionsObservedAt: '2026-12-29T15:03:03.000Z',
                        positionSnapshotId: posSnap.snapshotId,
                        accountEventId: accReceipt.eventId,
                        orders: [],
                        ordersObservedAt: '2026-12-29T15:03:03.000Z',
                        fills: [f1.fill, f2.fill],
                        fees: [],
                        valuation,
                        reconciledAt: '2026-12-29T15:03:03.000Z',
                        ledgerPostingRequired: true,
                      }
                    }),
                  )
                  .pipe(Effect.flip)
              }),
            ),
          )
          expect(failed).toMatchObject({ operation: 'reconciliation', failure: 'ledger' })
          expect(sawCommittedTxBeforePost).toBe(true)
          expect(writerFenceFreeDuringPost).toBe(true)
          expect(yield* sql`SELECT count(*)::int AS n FROM fills`).toEqual([{ n: 2 }])
          expect(yield* sql`SELECT count(*)::int AS n FROM accounting_transactions`).toEqual([{ n: 2 }])
          expect(yield* sql`SELECT count(*)::int AS n FROM accounting_receipts`).toEqual([{ n: 0 }])
        } finally {
          yield* Effect.promise(() => witnessRuntime.dispose())
        }

        journalControl.failAfterPosts = undefined
        const retry = yield* reconciliation.reconcile(
          accountId,
          Effect.gen(function* () {
            const acc = makeAccountEvent('rb-cut', '999800000000', '1000000000000', '2026-12-29T15:03:03.000Z')
            const accReceipt = yield* events.ingest(acc)
            yield* reconciliation.retainCashReporting({
              account: acc.account,
              accountEventId: accReceipt.eventId,
              cashReportingQuantumMicros: '1',
            })
            yield* accounting.accountMany([f1, f2])
            const posHash = hash('rb-pos')
            const p1 = makePositionEvent(
              posHash,
              'AMD',
              '1000000000',
              '100000000',
              '100000000',
              '2026-12-29T15:03:03.000Z',
            )
            const p2 = makePositionEvent(
              posHash,
              'NVDA',
              '1000000000',
              '100000000',
              '100000000',
              '2026-12-29T15:03:03.000Z',
            )
            const posSnap = yield* events.ingestPositions(
              makePositionSnapshot(posHash, '2026-12-29T15:03:03.000Z', [p1, p2]),
            )
            const valuation = yield* valuations.value({
              accountEventId: accReceipt.eventId,
              positionSnapshotId: posSnap.snapshotId,
            })
            return {
              account: acc.account,
              cashReportingQuantumMicros: '1' as const,
              positions: [p1.position, p2.position],
              positionsObservedAt: '2026-12-29T15:03:03.000Z',
              positionSnapshotId: posSnap.snapshotId,
              accountEventId: accReceipt.eventId,
              orders: [],
              ordersObservedAt: '2026-12-29T15:03:03.000Z',
              fills: [f1.fill, f2.fill],
              fees: [],
              valuation,
              reconciledAt: '2026-12-29T15:03:03.000Z',
              ledgerPostingRequired: true,
            }
          }),
        )
        expect(retry.persisted.reconciliation.status).toBe(ReconciliationStatus.Exact)
        expect(yield* sql`SELECT count(*)::int AS n FROM accounting_transactions`).toEqual([{ n: 2 }])
        expect(yield* sql`SELECT count(*)::int AS n FROM accounting_receipts`).toEqual([{ n: 2 }])
      }),
    )
  })

  test('fails closed on stored transaction or receipt tampering during replay', async () => {
    const f1 = makeFillEvent(
      'tamper-1',
      'AAPL',
      OrderSide.Buy,
      '1000000000',
      '100000000000',
      '2026-12-29T15:04:01.000Z',
    )
    const badHash = '0'.repeat(64)

    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        const events = yield* BrokerEventStore
        const accounting = yield* FillAccountingStore

        yield* events.ingest(makeAccountEvent('tamper-open', '1000000000000', '1000000000000', openingAt))
        yield* accounting.accountMany([f1])

        const [originalTx] = yield* sql<{ content_hash: string }>`
          SELECT content_hash FROM accounting_transactions LIMIT 1
        `
        yield* sql`ALTER TABLE accounting_transactions DISABLE TRIGGER accounting_transactions_append_only`
        yield* sql`UPDATE accounting_transactions SET content_hash = ${badHash}`
        yield* sql`ALTER TABLE accounting_transactions ENABLE TRIGGER accounting_transactions_append_only`

        const txTamper = yield* accounting.accountMany([f1]).pipe(Effect.flip)
        expect(txTamper).toMatchObject({ operation: 'account', failure: 'conflict' })

        yield* sql`ALTER TABLE accounting_transactions DISABLE TRIGGER accounting_transactions_append_only`
        yield* sql`UPDATE accounting_transactions SET content_hash = ${originalTx!.content_hash}`
        yield* sql`ALTER TABLE accounting_transactions ENABLE TRIGGER accounting_transactions_append_only`

        yield* sql`ALTER TABLE accounting_receipts DISABLE TRIGGER accounting_receipts_append_only`
        yield* sql`UPDATE accounting_receipts SET content_hash = ${badHash}`
        yield* sql`ALTER TABLE accounting_receipts ENABLE TRIGGER accounting_receipts_append_only`

        const rcptTamper = yield* accounting.accountMany([f1]).pipe(Effect.flip)
        expect(rcptTamper).toMatchObject({ operation: 'receipt', failure: 'conflict' })
      }),
    )
  })

  test('decodes full intent protection JSONB via protection_tag for short-protected fills', async () => {
    const intentId = hash('short-protection-intent')
    const at = '2026-12-29T15:05:01.000Z'
    const shortFill = makeFillEvent('short-prot-1', 'NVDA', OrderSide.Sell, '1000000000', '100000000000', at, {
      intentId,
    })

    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        const authority = yield* AuthorityGenerationStore
        const events = yield* BrokerEventStore
        const accounting = yield* FillAccountingStore

        const generationHash = hash('short-prot-gen')
        yield* authority.readOrInitializeObserveAuthority({
          generationHash,
          maximum: Authority.Observe,
        })
        const cycles = yield* makeCycleStore()
        const start = '2026-12-29T15:00:00.000Z'
        const window = Result.getOrThrow(
          tradingWindow(continuousMarketHours, start, { ...continuousExecutionPolicy, sessionEntryCutoffMs: 0 }),
        )
        if (window === null) throw new Error('Missing continuous window')
        const policy = Result.getOrThrow(makeCycleExecutionPolicyFromModel(defaultJevProtocolDocument.executionModel))
        if (policy.schemaVersion !== 'bayn.autonomous-cycle-execution-policy.v3') {
          throw new Error('Unexpected execution policy')
        }
        const draft = Result.getOrThrow(
          makeIntradayCycleDraft(
            {
              cycleBindingId: hash('short-prot-cycle'),
              strategyName: 'jev',
              strategyProtocolHash: hash('short-prot-protocol'),
              accountId,
              executionPolicy: policy,
            },
            continuousMarketHours,
            window,
          ),
        )
        const acquired = yield* cycles.acquire(draft, start)
        yield* cycles.activate(acquired.cycle.identity.cycleId, start)
        const cycleId = acquired.cycle.identity.cycleId
        yield* events.ingest(makeAccountEvent('short-prot-open', '1000000000000', '1000000000000', openingAt))
        const protection = {
          _tag: 'EquityShortBracket',
          stopPriceMicros: '105000000',
          stopLimitPriceMicros: '106000000',
          profitLimitPriceMicros: '95000000',
        }
        yield* sql`ALTER TABLE intents DISABLE TRIGGER intents_strategy_protection_plan`
        yield* sql`
          INSERT INTO intents (
            intent_id, schema_version, account_id, client_order_id, symbol, side, order_type, time_in_force,
            quantity_atoms, notional_limit_micros, limit_price_micros, protection, state, created_at, updated_at,
            cycle_id, strategy_name, decision_hash, policy_hash, authority_generation_hash
          ) VALUES (
            ${intentId}, 'bayn.execution-intent.v5', ${accountId}, ${shortFill.fill.clientOrderId}, 'NVDA',
            'SELL', 'LIMIT', 'DAY', 1000000000, 100000000, 100000000, ${JSON.stringify(protection)}::jsonb,
            'PLANNED', ${at}::timestamptz, ${at}::timestamptz,
            ${cycleId}, 'jev', ${hash('short-prot-decision')},
            ${hash('short-prot-policy')}, ${generationHash}
          )
        `
        yield* sql`ALTER TABLE intents ENABLE TRIGGER intents_strategy_protection_plan`

        const receipts = yield* accounting.accountMany([shortFill])
        expect(receipts).toHaveLength(1)
        const [tx] = yield* sql<{ schema_version: string; quantity_delta_atoms: string }>`
          SELECT schema_version, quantity_delta_atoms::text AS quantity_delta_atoms
          FROM accounting_transactions
          WHERE intent_id = ${intentId}
        `
        expect(tx).toEqual({
          schema_version: 'bayn.equity-short-accounting-transaction.v1',
          quantity_delta_atoms: '-1000000000',
        })
      }),
    )
  })
})

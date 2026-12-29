import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { NodeServices } from '@effect/platform-node'
import { PgClient } from '@effect/sql-pg'
import { Effect, Layer, ManagedRuntime, Redacted, Result } from 'effect'

import { nativeJevFixture } from '../jev/native.test-support'
import { JevPurpose } from '../jev/portfolio'
import { baynTestPostgresUrl } from '../test-environment.test-support'
import { makeJevPositionStore, verifyJevPortfolioSources } from './jev-position-postgres'
import { PostgresClientLive } from './postgres-client'

const describePostgres = baynTestPostgresUrl === undefined ? describe.skip : describe
const accountId = 'account'
const cycleId = 'a'.repeat(64)
const entryDecisionHash = 'b'.repeat(64)
const strategyDecisionHash = 'c'.repeat(64)
const authorityGenerationHash = 'd'.repeat(64)
const at = '2026-09-04T16:01:00.000Z'
const pad10Mb = 'x'.repeat(10 * 1024 * 1024)

const makeBaseDocument = (portfolio: ReturnType<typeof nativeJevFixture>['portfolio'], padded = false) => {
  if (portfolio.purpose !== JevPurpose.Manage) throw new Error('Expected managed Jev portfolio')
  const createdAt = portfolio.entryFills[0]?.occurredAt ?? portfolio.brokerState.reconciliation.reconciledAt
  return {
    createdAt,
    orderedIntentIds: [...portfolio.entryIntentIds],
    bindings: {
      accountId,
      strategyDecisionHash,
      authorityGenerationHash,
    },
    strategyDecision: {
      schemaVersion: 'bayn.jev-entry-target.v7',
      exitPolicy: portfolio.exitPolicy,
      evidence: {
        observation: {
          protocol: {
            schemaVersion: 'bayn.jev-protocol.v47',
            equityPolicyHash: '0'.repeat(64),
          },
          ...(portfolio.xenonHistory === undefined ? {} : { xenonHistory: portfolio.xenonHistory }),
        },
      },
    },
    ...(padded ? { diagnosticPadding: pad10Mb } : {}),
  }
}

describePostgres('single-detoast Jev position decision verification', () => {
  const runtime = ManagedRuntime.make(
    PostgresClientLive({
      operationTimeoutMs: 15_000,
      postgres: {
        url: Redacted.make(baynTestPostgresUrl ?? 'postgresql://unused/unused'),
        tls: false,
        caPath: '/unused',
      },
    }).pipe(Layer.provideMerge(NodeServices.layer)),
  )
  beforeAll(() => runtime.runPromise(Effect.void))
  afterAll(() => runtime.dispose())

  const withFixture = (
    padded: boolean,
    run: (
      sql: PgClient.PgClient,
      portfolio: Extract<ReturnType<typeof nativeJevFixture>['portfolio'], { readonly purpose: JevPurpose.Manage }>,
      baseDocument: ReturnType<typeof makeBaseDocument>,
    ) => Effect.Effect<void, unknown, PgClient.PgClient>,
  ) =>
    runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        const native = nativeJevFixture(JevPurpose.Manage, at, accountId)
        if (native.portfolio.purpose !== JevPurpose.Manage) throw new Error('Expected managed Jev portfolio')
        const portfolio = {
          ...native.portfolio,
          entryDecisionHash,
        }
        const r = portfolio.brokerState.reconciliation
        const fill = portfolio.entryFills[0]
        const intentId = portfolio.entryIntentIds[0]
        if (fill === undefined || intentId === undefined) throw new Error('Expected fill and intent')
        const baseDocument = makeBaseDocument(portfolio, padded)
        yield* sql.withTransaction(
          Effect.gen(function* () {
            yield* sql`CREATE TEMP TABLE reconciliations (
              reconciliation_id text PRIMARY KEY, account_id text, expected_hash text, observed_hash text,
              content_hash text, status text, discrepancies jsonb, reconciled_at timestamptz
            ) ON COMMIT DROP`
            yield* sql`CREATE TEMP TABLE autonomous_cycles (
              cycle_id text PRIMARY KEY, account_id text, strategy_name text, state text
            ) ON COMMIT DROP`
            yield* sql`CREATE TEMP TABLE autonomous_cycle_shadow_decisions (
              cycle_id text, decision_hash text, document jsonb, PRIMARY KEY (cycle_id, decision_hash)
            ) ON COMMIT DROP`
            yield* sql`CREATE TEMP TABLE autonomous_cycle_paper_closures (cycle_id text, document jsonb) ON COMMIT DROP`
            yield* sql`CREATE TEMP TABLE autonomous_cycle_paper_close_replans (cycle_id text, document jsonb) ON COMMIT DROP`
            yield* sql`CREATE TEMP TABLE intents (
              intent_id text PRIMARY KEY, cycle_id text, account_id text, strategy_name text,
              decision_hash text, authority_generation_hash text, symbol text, side text, order_type text,
              quantity_atoms numeric, client_order_id text, protection jsonb,
              state text, terminal_outcome text, updated_at timestamptz, created_at timestamptz
            ) ON COMMIT DROP`
            yield* sql`CREATE TEMP TABLE jev_be30_commands (
              intent_id text, account_id text, command jsonb, command_hash text, admitted_at timestamptz
            ) ON COMMIT DROP`
            yield* sql`CREATE TEMP TABLE native_protection_cancel_commands (
              intent_id text, account_id text, broker_order_id text, requested_at timestamptz,
              exit_target jsonb, reanchor boolean NOT NULL DEFAULT false
            ) ON COMMIT DROP`
            yield* sql`CREATE TEMP TABLE broker_events (
              event_id text PRIMARY KEY, occurred_at timestamptz, observed_at timestamptz
            ) ON COMMIT DROP`
            yield* sql`CREATE TEMP TABLE fills (
              event_id text PRIMARY KEY, schema_version text, account_id text, fill_id text,
              broker_order_id text, client_order_id text, intent_id text, symbol text, side text,
              quantity_atoms numeric, price_atoms numeric, fee_micros numeric
            ) ON COMMIT DROP`
            yield* sql`CREATE TEMP TABLE orders (
              broker_order_id text, account_id text, intent_id text, symbol text, side text,
              order_type text, time_in_force text, stop_price_micros numeric, limit_price_micros numeric,
              quantity_atoms numeric, filled_quantity_atoms numeric, parent_broker_order_id text,
              client_order_id text, event_id text PRIMARY KEY
            ) ON COMMIT DROP`
            yield* sql`CREATE TEMP TABLE accounting_transactions (
              broker_event_id text, intent_id text, account_id text, symbol text, side text,
              quantity_atoms numeric, price_atoms numeric, fee_micros numeric,
              quantity_delta_atoms numeric, cost_basis_delta_micros numeric, occurred_at timestamptz
            ) ON COMMIT DROP`
            yield* sql`CREATE TEMP TABLE accounting_receipts (
              broker_event_id text PRIMARY KEY, intent_id text, recorded_at timestamptz
            ) ON COMMIT DROP`
            yield* sql`CREATE TEMP TABLE broker_inventory_debits (
              account_id text, symbol text, posted boolean, effective_at timestamptz,
              quantity_atoms numeric, cost_basis_micros numeric
            ) ON COMMIT DROP`

            yield* sql`INSERT INTO reconciliations VALUES (
              ${r.reconciliationId}, ${accountId}, ${r.expectedHash}, ${r.observedHash},
              ${r.contentHash}, 'EXACT', '[]'::jsonb, ${r.reconciledAt}::timestamptz
            )`
            yield* sql`INSERT INTO autonomous_cycles VALUES (${cycleId}, ${accountId}, 'jev', 'ACTIVE')`
            yield* sql`INSERT INTO autonomous_cycle_shadow_decisions VALUES (
              ${cycleId}, ${entryDecisionHash}, ${JSON.stringify(baseDocument)}::jsonb
            )`
            yield* sql`INSERT INTO intents VALUES (
              ${intentId}, ${cycleId}, ${accountId}, 'jev', ${strategyDecisionHash}, ${authorityGenerationHash},
              ${fill.symbol}, ${fill.side}, 'LIMIT', ${fill.quantityAtoms}, ${fill.clientOrderId}, NULL,
              'TERMINAL', 'FILLED', ${fill.occurredAt}::timestamptz, ${fill.occurredAt}::timestamptz
            )`
            for (const [index, entryFill] of portfolio.entryFills.entries()) {
              const fillEventId = `${index + 1}`.repeat(64)
              yield* sql`INSERT INTO broker_events VALUES (
                ${fillEventId}, ${entryFill.occurredAt}::timestamptz, ${entryFill.occurredAt}::timestamptz
              )`
              yield* sql`INSERT INTO fills VALUES (
                ${fillEventId}, ${entryFill.schemaVersion}, ${entryFill.accountId}, ${entryFill.fillId},
                ${entryFill.brokerOrderId}, ${entryFill.clientOrderId}, ${entryFill.intentId ?? null},
                ${entryFill.symbol}, ${entryFill.side}, ${entryFill.quantityAtoms}, ${entryFill.priceAtoms}, ${entryFill.feeMicros}
              )`
              yield* sql`INSERT INTO accounting_transactions VALUES (
                ${fillEventId}, ${entryFill.intentId ?? null}, ${entryFill.accountId}, ${entryFill.symbol}, ${entryFill.side},
                ${entryFill.quantityAtoms}, ${entryFill.priceAtoms}, ${entryFill.feeMicros},
                ${entryFill.quantityAtoms}, ${portfolio.entryInventoryDebit.costBasisMicros}, ${entryFill.occurredAt}::timestamptz
              )`
              yield* sql`INSERT INTO accounting_receipts VALUES (
                ${fillEventId}, ${entryFill.intentId ?? null}, ${entryFill.occurredAt}::timestamptz
              )`
            }
            yield* sql`INSERT INTO broker_inventory_debits VALUES (
              ${accountId}, ${fill.symbol}, true, ${fill.occurredAt}::timestamptz,
              ${portfolio.entryInventoryDebit.quantityAtoms}, ${portfolio.entryInventoryDebit.costBasisMicros}
            )`
            yield* run(sql, portfolio, baseDocument)
          }),
        )
      }),
    )

  test('verifyJevPortfolioSources and makeJevPositionStore().read pass on a 10MB TOASTed decision document', async () => {
    await withFixture(true, (sql, portfolio) =>
      Effect.gen(function* () {
        yield* verifyJevPortfolioSources(sql, cycleId, portfolio)
        const store = yield* makeJevPositionStore
        const readPortfolio = yield* store.read({
          cycleId,
          entryDecisionHash,
          brokerState: portfolio.brokerState,
        })
        expect(readPortfolio.entryDecisionHash).toBe(entryDecisionHash)
        expect(readPortfolio.entryIntentIds).toEqual(portfolio.entryIntentIds)
        expect(readPortfolio.entryFills).toEqual(portfolio.entryFills)
        expect(readPortfolio.entryInventoryDebit).toEqual(portfolio.entryInventoryDebit)
      }),
    )
  })

  test.each([
    'accountId',
    'exitPolicy',
    'xenonHistory',
    'equityPolicyHash',
    'orderedIntentIds',
    'createdAt',
    'intent.decision_hash',
    'intent.authority_generation_hash',
  ] as const)('single-detoast verifyJevPortfolioSources fails closed on tampered %s', async (field) => {
    await withFixture(false, (sql, portfolio, baseDocument) =>
      Effect.gen(function* () {
        // Prove the untampered row verifies before mutating one field so tamper assertions cannot pass vacuously.
        yield* verifyJevPortfolioSources(sql, cycleId, portfolio)
        const target = field === 'equityPolicyHash' ? { ...portfolio, xenonOpeningEntryOnly: true as const } : portfolio
        if (field === 'accountId') {
          const doc = { ...baseDocument, bindings: { ...baseDocument.bindings, accountId: 'other-account' } }
          yield* sql`UPDATE autonomous_cycle_shadow_decisions SET document = ${JSON.stringify(doc)}::jsonb`
        } else if (field === 'exitPolicy') {
          const doc = {
            ...baseDocument,
            strategyDecision: { ...baseDocument.strategyDecision, exitPolicy: { plans: {} } },
          }
          yield* sql`UPDATE autonomous_cycle_shadow_decisions SET document = ${JSON.stringify(doc)}::jsonb`
        } else if (field === 'xenonHistory') {
          const doc = {
            ...baseDocument,
            strategyDecision: {
              ...baseDocument.strategyDecision,
              evidence: {
                observation: {
                  ...baseDocument.strategyDecision.evidence.observation,
                  xenonHistory: { version: 'tampered' },
                },
              },
            },
          }
          yield* sql`UPDATE autonomous_cycle_shadow_decisions SET document = ${JSON.stringify(doc)}::jsonb`
        } else if (field === 'equityPolicyHash') {
          const doc = {
            ...baseDocument,
            strategyDecision: {
              ...baseDocument.strategyDecision,
              evidence: {
                observation: {
                  ...baseDocument.strategyDecision.evidence.observation,
                  protocol: { schemaVersion: 'bayn.jev-protocol.v59', equityPolicyHash: '1'.repeat(64) },
                },
              },
            },
          }
          yield* sql`UPDATE autonomous_cycle_shadow_decisions SET document = ${JSON.stringify(doc)}::jsonb`
        } else if (field === 'orderedIntentIds') {
          const doc = { ...baseDocument, orderedIntentIds: ['f'.repeat(64)] }
          yield* sql`UPDATE autonomous_cycle_shadow_decisions SET document = ${JSON.stringify(doc)}::jsonb`
        } else if (field === 'createdAt') {
          const doc = { ...baseDocument, createdAt: '2026-09-04T16:05:00.000Z' }
          yield* sql`UPDATE autonomous_cycle_shadow_decisions SET document = ${JSON.stringify(doc)}::jsonb`
        } else if (field === 'intent.decision_hash') {
          yield* sql`UPDATE intents SET decision_hash = ${'f'.repeat(64)}`
        } else if (field === 'intent.authority_generation_hash') {
          yield* sql`UPDATE intents SET authority_generation_hash = ${'f'.repeat(64)}`
        }
        const checked = yield* Effect.result(verifyJevPortfolioSources(sql, cycleId, target))
        expect(Result.isFailure(checked), field).toBe(true)
      }),
    )
  })
})

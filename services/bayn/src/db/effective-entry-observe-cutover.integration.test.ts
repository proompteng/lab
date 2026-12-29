import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { NodeServices } from '@effect/platform-node'
import { PgClient, PgMigrator } from '@effect/sql-pg'
import { Effect, Layer, ManagedRuntime, Redacted, Result } from 'effect'

import v38ObserveCutover from '../../migrations/0183_effective_entry_observe_cutover'
import v39ObserveCutover from '../../migrations/0186_jev114_observe_cutover'
import v40ObserveCutover from '../../migrations/0199_equity_short_observe_cutover'
import v41ObserveCutover from '../../migrations/0212_risk_symmetry_observe_cutover'
import v42ObserveCutover from '../../migrations/0216_stop_floor_reward_risk_observe_cutover'
import v43ObserveCutover from '../../migrations/0218_v43_paper_settlement'
import v44ObserveCutover from '../../migrations/0221_v44_paper_settlement'
import v2PaperSettlement from '../../migrations/0229_intraday_alpha_v2_paper_settlement'
import v3PaperSettlement from '../../migrations/0236_intraday_alpha_v3_paper_settlement'
import v45ProtocolCutover from '../../migrations/0240_v45_protocol_cutover'
import v46ProtocolCutover from '../../migrations/0241_v46_protocol_cutover'
import v47ProtocolCutover from '../../migrations/0245_v47_protocol_cutover'
import v49ProtocolCutover from '../../migrations/0248_v49_protocol_cutover'
import v50ProtocolCutover from '../../migrations/0250_v50_protocol_cutover'
import v52ProtocolCutover from '../../migrations/0253_v52_protocol_cutover'
import v53ProtocolCutover from '../../migrations/0254_v53_protocol_cutover'
import v54ProtocolCutover from '../../migrations/0255_v54_protocol_cutover'
import v55ProtocolCutover from '../../migrations/0256_v55_protocol_cutover'
import v56ProtocolCutover from '../../migrations/0257_v56_protocol_cutover'
import v57ProtocolCutover from '../../migrations/0258_v57_protocol_cutover'
import v58ProtocolCutover from '../../migrations/0259_v58_protocol_cutover'
import v59ProtocolCutover from '../../migrations/0260_v59_protocol_cutover'
import xenonPaperVetoes from '../../migrations/0264_xenon_paper_vetoes'
import xenonReconciledBaskets from '../../migrations/0265_xenon_reconciled_baskets'
import xenonMarketableEntryExecution from '../../migrations/0269_xenon_marketable_entry_execution'
import v59SessionSchedule from '../../migrations/0261_v59_session_schedule'
import {
  candidateJevProtocolV52Document,
  candidateJevProtocolV53Document,
  candidateJevProtocolV54Document,
  candidateJevProtocolV55Document,
  candidateJevProtocolV56Document,
  candidateJevProtocolV57Document,
  candidateJevProtocolV58Document,
  candidateJevProtocolV59Document,
  retainedMorningV59Document,
  retainedReconciledV59Document,
  retainedRollingV59Document,
  retainedVetoV59Document,
  decodeJevProtocol,
  defaultJevProtocolDocument,
  jevBehaviorHash,
  retainedJevProtocolV44Document,
  retainedJevProtocolV45Document,
  retainedJevProtocolV46Document,
  retainedJevProtocolV47Document,
  retainedJevProtocolV49Document,
} from '../jev/protocol'
import { makeStrategyProtocolHashResult } from '../contracts'
import {
  intradayAlphaStrategyIdentity,
  makeIntradayAlphaPolicy,
  makePureEtfPolicy,
} from '../strategy/intraday-alpha/policy'
import { BrokerEnvironment, BrokerProvider, makeBrokerIdentity } from '../broker/identity'
import { Authority } from '../execution/contracts'
import { canonicalHashV1Result, canonicalJsonV1Result } from '../hash'
import { baynTestPostgresUrl } from '../test-environment.test-support'
import { makeAuthorityPostgres } from './execution-store/authority-shared'
import { makeObserveAuthorityInterpreter } from './execution-store/observe-authority'
import { migrationLoader } from './migrations'
import { migratePostgresSchemaWhere, resetAndMigratePostgresSchemaWhere } from '../testing/postgres-schema.test-support'
import { prepareClonedPostgres, type PostgresTestTemplate } from '../testing/postgres-template.test-support'

const integration = baynTestPostgresUrl === undefined ? describe.skip : describe
const url = baynTestPostgresUrl ?? 'postgresql://bayn:bayn@127.0.0.1:5432/bayn_test'

const makePostgres = (databaseUrl: string) =>
  PgClient.layer({ url: Redacted.make(databaseUrl), maxConnections: 1 }).pipe(Layer.provideMerge(NodeServices.layer))

// Migration 183 starts the OBSERVE cases. Clone protocol cases before 238 so its
// database-specific CONNECT grant is applied to every actual test database.
const firstCutover = 183
const databaseGrant = 238
const preparePrefix = (before: number) =>
  prepareClonedPostgres(url, (databaseUrl) =>
    Effect.runPromise(
      resetAndMigratePostgresSchemaWhere((id) => id < before).pipe(Effect.provide(makePostgres(databaseUrl))),
    ),
  )
let observeTemplate: PostgresTestTemplate
let protocolTemplate: PostgresTestTemplate
if (baynTestPostgresUrl !== undefined) {
  beforeAll(async () => {
    observeTemplate = await preparePrefix(firstCutover)
    protocolTemplate = await preparePrefix(databaseGrant)
  }, 30_000)
  afterAll(async () => {
    try {
      await protocolTemplate?.dispose()
    } finally {
      await observeTemplate?.dispose()
    }
  })
}

const withPriorSchema = async <A, E>(
  cutover: number,
  body: Effect.Effect<A, E, Layer.Success<ReturnType<typeof makePostgres>>>,
): Promise<A> => {
  if (cutover < firstCutover) throw new Error('Cutover precedes the shared migration prefix')
  const database = await (cutover >= databaseGrant ? protocolTemplate : observeTemplate).clone()
  try {
    return await Effect.runPromise(
      migratePostgresSchemaWhere((id) => id < cutover).pipe(
        Effect.andThen(body),
        Effect.provide(makePostgres(database.url)),
      ),
    )
  } finally {
    await database.dispose()
  }
}

const retainedV44Protocol = Result.getOrThrow(decodeJevProtocol(retainedJevProtocolV44Document))
const retainedV2 = Result.getOrThrow(intradayAlphaStrategyIdentity(makeIntradayAlphaPolicy(retainedV44Protocol)))
const retainedV3 = Result.getOrThrow(intradayAlphaStrategyIdentity(makePureEtfPolicy(retainedV44Protocol)))
for (const {
  behaviorHash = '76f0e134e622ada19cb1b087d83da60b54a36d33c86c6c0eee2642ee3fbd3e67',
  schemaVersion,
  migrationId,
  effectiveEntryObserveCutover,
  parameterHash,
  protocolHash,
  rejectionMessage,
  requiresFreshPositionSnapshot = false,
  freshnessSeconds = 60,
} of [
  {
    schemaVersion: 'bayn.jev.protocol.v38',
    migrationId: 183,
    effectiveEntryObserveCutover: v38ObserveCutover,
    parameterHash: 'fa21a9d606eed0332637937d4d46035ba649d3fef968ab39480af796f13f419b',
    protocolHash: '489e704106e73592eb03dd8daf0750cbbb157e4d257bf53b948da1449b0c2d3c',
    rejectionMessage:
      'effective-entry OBSERVE cutover requires terminal cycles, flat positions, settled orders, fresh exact reconciliation, complete accounting and no unexpired inference claims',
  },
  {
    schemaVersion: 'bayn.jev.protocol.v39',
    migrationId: 186,
    effectiveEntryObserveCutover: v39ObserveCutover,
    parameterHash: 'a03aad6fdf2c2f9d958f5922e69da57fbd2b6e3575941840076b20cebd5a0c54',
    protocolHash: '769bf588ec2944657b235e12c8c43a431339eab51ee4159cd44909ceaa9fed34',
    rejectionMessage:
      'Jev 1.14 OBSERVE cutover requires terminal cycles, flat positions, settled orders, fresh exact reconciliation, complete accounting and no unexpired inference claims',
  },
  {
    schemaVersion: 'bayn.jev.protocol.v40',
    migrationId: 199,
    effectiveEntryObserveCutover: v40ObserveCutover,
    parameterHash: '6b47647a539b3a35971cfbc596c0a431300cababddea3d50ea460b4308a671bb',
    protocolHash: '140d646d825c1f77d3c5e1f21c425680f64d99226d2c2aacca97f70b11675dcf',
    rejectionMessage:
      'native equity short OBSERVE cutover requires terminal cycles, flat positions, settled orders, fresh exact reconciliation, complete accounting and no unexpired inference claims',
  },
  {
    schemaVersion: 'bayn.jev.protocol.v41',
    migrationId: 212,
    effectiveEntryObserveCutover: v41ObserveCutover,
    parameterHash: '004604dcc48754ff553976d366a4d7643a6a3a1157acac4b89acc879b56c4696',
    protocolHash: 'b97dc08473946b82b89f9e4bfae09d18c4bae4ebd8b854f5a6b2b805e35a19c9',
    rejectionMessage:
      'risk-symmetry OBSERVE cutover requires terminal cycles, flat positions, settled orders, fresh exact reconciliation, complete accounting and no unexpired inference claims',
  },
  {
    schemaVersion: 'bayn.jev.protocol.v42',
    migrationId: 216,
    effectiveEntryObserveCutover: v42ObserveCutover,
    parameterHash: 'c78a10a127b6d4fbfd2fa3d2a433744f02295aa9a2b47b20bacfbd9804ba8ed5',
    protocolHash: '825c8806ba7d16783fcb96fc0d12f49b1e35f03ee81d82f6990bc7b11174d339',
    rejectionMessage:
      'stop-floor reward-risk OBSERVE cutover requires terminal cycles, flat positions, settled orders, fresh exact reconciliation, complete accounting and no unexpired inference claims',
  },
  {
    schemaVersion: 'bayn.jev.protocol.v43',
    migrationId: 218,
    effectiveEntryObserveCutover: v43ObserveCutover,
    parameterHash: '810fedc00003ee940f3af6982ce65357662e241ec8c43b7d89922f6766108774',
    protocolHash: 'f9eaf3c7258e7f9bb5c4f070cfbde7d119cd6cd43f1272653f713bea680da17e',
    rejectionMessage:
      'v43 PAPER settlement requires terminal cycles, flat positions, settled orders, fresh exact reconciliation, complete accounting and no unexpired inference claims',
  },
  {
    schemaVersion: 'bayn.jev.protocol.v44',
    migrationId: 221,
    effectiveEntryObserveCutover: v44ObserveCutover,
    parameterHash: 'ba1bf25a3c184102bb0243ee2311cd76406a952f48533d7e4bfe1dd04c80e2b3',
    protocolHash: 'a6b1d3f53ffefeb407e82c2821c7843f4ff0c952ff66ebf714d30aa24f6257f1',
    rejectionMessage:
      'v44 PAPER settlement requires terminal cycles, flat positions, settled orders, fresh exact reconciliation, complete accounting and no unexpired inference claims',
  },
  {
    schemaVersion: retainedV2.strategy.parameterSchemaVersion,
    migrationId: 229,
    effectiveEntryObserveCutover: v2PaperSettlement,
    behaviorHash: retainedV2.strategy.behaviorHash,
    parameterHash: retainedV2.strategy.parameterHash,
    protocolHash: retainedV2.protocolHash,
    requiresFreshPositionSnapshot: true,
    freshnessSeconds: 120,
    rejectionMessage:
      'intraday-alpha v2 PAPER settlement requires terminal cycles, flat positions, settled orders, fresh exact reconciliation, complete accounting and no unexpired inference claims',
  },
  {
    schemaVersion: retainedV3.strategy.parameterSchemaVersion,
    migrationId: 236,
    effectiveEntryObserveCutover: v3PaperSettlement,
    behaviorHash: retainedV3.strategy.behaviorHash,
    parameterHash: retainedV3.strategy.parameterHash,
    protocolHash: retainedV3.protocolHash,
    requiresFreshPositionSnapshot: true,
    freshnessSeconds: 120,
    rejectionMessage:
      'intraday-alpha v3 PAPER settlement requires terminal cycles, flat positions, settled orders, fresh exact reconciliation, complete accounting and no unexpired inference claims',
  },
]) {
  const hash = (value: string) => Result.getOrThrow(canonicalHashV1Result({ value }))

  const guardFixture = Effect.gen(function* () {
    const sql = yield* PgClient.PgClient
    // Reuse only the temporary table definitions on this connection. Each transaction starts with empty rows.
    yield* sql.unsafe(`DO $fixture$ BEGIN
    IF to_regclass('pg_temp.intents') IS NULL THEN
      CREATE TEMP TABLE intents(intent_id text,state text,account_id text) ON COMMIT DELETE ROWS;
      CREATE TEMP TABLE autonomous_cycles(state text) ON COMMIT DELETE ROWS;
      CREATE TEMP TABLE accounting_transactions(account_id text,symbol text,quantity_delta_atoms bigint,cost_basis_delta_micros bigint,broker_event_id text,transaction_id text DEFAULT 'transaction') ON COMMIT DELETE ROWS;
      CREATE TEMP TABLE broker_inventory_debits(account_id text,symbol text,quantity_atoms bigint,cost_basis_micros bigint,posted boolean) ON COMMIT DELETE ROWS;
      CREATE TEMP TABLE position_snapshots(account_id text,position_count integer,observed_at timestamptz,snapshot_id text) ON COMMIT DELETE ROWS;
      CREATE TEMP TABLE accounting_receipts(broker_event_id text,receipt_id text) ON COMMIT DELETE ROWS;
      CREATE TEMP TABLE fills(event_id text) ON COMMIT DELETE ROWS;
      CREATE TEMP TABLE orders(account_id text,broker_order_id text,status text,event_id text) ON COMMIT DELETE ROWS;
      CREATE TEMP TABLE broker_events(event_id text,source_sequence bigint) ON COMMIT DELETE ROWS;
      CREATE TEMP TABLE authority_generations(generation_hash text,account_id text,strategy_name text,strategy_parameter_schema_version text,strategy_behavior_hash text,strategy_parameter_hash text,strategy_protocol_hash text) ON COMMIT DELETE ROWS;
      CREATE TEMP TABLE authority_state(generation_hash text,maximum text,effective text,kill_state text,reason text,version bigint,updated_at timestamptz) ON COMMIT DELETE ROWS;
      CREATE TEMP TABLE reconciliations(account_id text,status text,reconciled_at timestamptz,reconciliation_id text) ON COMMIT DELETE ROWS;
      CREATE TEMP TABLE mutation_events(intent_id text,occurred_at timestamptz) ON COMMIT DELETE ROWS;
      CREATE TEMP TABLE jev_evaluation_requests(request_id text,payload jsonb) ON COMMIT DELETE ROWS;
      CREATE TEMP TABLE jev_evaluation_resolutions(request_id text) ON COMMIT DELETE ROWS;
      CREATE TEMP TABLE jev_evaluation_receipts(unused integer) ON COMMIT DELETE ROWS;
      CREATE TEMP TABLE jev_inference_handoffs(unused integer) ON COMMIT DELETE ROWS;
      CREATE TEMP TABLE jev_chart_dispatch_claims(unused integer) ON COMMIT DELETE ROWS;
      CREATE TEMP TABLE jev_chart_terminal_receipts(unused integer) ON COMMIT DELETE ROWS;
      CREATE TEMP TABLE inference_expense_quotes(unused integer) ON COMMIT DELETE ROWS;
      CREATE TEMP TABLE jev_staged_dispatch_claims(unused integer) ON COMMIT DELETE ROWS;
      CREATE TEMP TABLE jev_staged_terminal_receipts(unused integer) ON COMMIT DELETE ROWS;
      CREATE TEMP TABLE jev_staged_skip_receipts(unused integer) ON COMMIT DELETE ROWS;
    END IF;
    INSERT INTO authority_state VALUES ('current','PAPER','PAPER','CLEAR',NULL,17,clock_timestamp()-interval '1 second');
    INSERT INTO reconciliations VALUES ('account','EXACT',clock_timestamp(),'fresh');
  END $fixture$`)
    yield* sql`INSERT INTO authority_generations VALUES
    ('current','account','jev',${schemaVersion},${behaviorHash},${parameterHash},${protocolHash})`
    if (requiresFreshPositionSnapshot)
      yield* sql`INSERT INTO position_snapshots VALUES ('account',0,clock_timestamp(),'initial-flat')`
  })

  const withGuardFixture = <A, E, R>(seed: string, body: Effect.Effect<A, E, R>) =>
    Effect.gen(function* () {
      const sql = yield* PgClient.PgClient
      return yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* guardFixture
          if (seed !== '') yield* sql.unsafe(`DO $fixture$ BEGIN ${seed}; END $fixture$`)
          return yield* body
        }),
      )
    })

  const readState = Effect.gen(function* () {
    const sql = yield* PgClient.PgClient
    const rows = yield* sql<{
      readonly generationHash: string
      readonly maximum: string
      readonly effective: string
      readonly kill: string
      readonly reason: string | null
      readonly version: string
      readonly updatedAt: string
    }>`SELECT generation_hash AS "generationHash",maximum,effective,kill_state AS kill,reason,
    version::text AS version,to_char(updated_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "updatedAt"
    FROM authority_state`
    expect(rows).toHaveLength(1)
    const row = rows[0]
    if (row === undefined) throw new Error('Missing fixture authority state')
    return row
  })

  const readRetainedRows = Effect.gen(function* () {
    const sql = yield* PgClient.PgClient
    return yield* sql`SELECT jsonb_build_object(
    'generations',(SELECT jsonb_agg(to_jsonb(g) ORDER BY generation_hash) FROM authority_generations g),
    'intents',(SELECT jsonb_agg(to_jsonb(i) ORDER BY intent_id) FROM intents i),
    'cycles',(SELECT jsonb_agg(to_jsonb(c) ORDER BY state) FROM autonomous_cycles c),
    'transactions',(SELECT jsonb_agg(to_jsonb(t) ORDER BY broker_event_id) FROM accounting_transactions t),
    'receipts',(SELECT jsonb_agg(to_jsonb(r) ORDER BY broker_event_id) FROM accounting_receipts r),
    'debits',(SELECT jsonb_agg(to_jsonb(d) ORDER BY account_id,symbol) FROM broker_inventory_debits d),
    'fills',(SELECT jsonb_agg(to_jsonb(f) ORDER BY event_id) FROM fills f),
    'orders',(SELECT jsonb_agg(to_jsonb(o) ORDER BY event_id) FROM orders o),
    'events',(SELECT jsonb_agg(to_jsonb(e) ORDER BY event_id) FROM broker_events e),
    'positions',(SELECT jsonb_agg(to_jsonb(p) ORDER BY snapshot_id) FROM position_snapshots p),
    'reconciliations',(SELECT jsonb_agg(to_jsonb(r) ORDER BY reconciliation_id) FROM reconciliations r),
    'mutations',(SELECT jsonb_agg(to_jsonb(m) ORDER BY intent_id,occurred_at) FROM mutation_events m),
    'requests',(SELECT jsonb_agg(to_jsonb(q) ORDER BY request_id) FROM jev_evaluation_requests q),
    'resolutions',(SELECT jsonb_agg(to_jsonb(r) ORDER BY request_id) FROM jev_evaluation_resolutions r)
  ) AS retained`
  })

  const blockers = [
    ...(requiresFreshPositionSnapshot
      ? [
          { name: 'no broker position snapshot', seed: 'DELETE FROM position_snapshots' },
          {
            name: 'stale broker position snapshot',
            seed: `UPDATE position_snapshots SET observed_at=clock_timestamp()-interval '${freshnessSeconds + 1} seconds'`,
          },
        ]
      : []),
    { name: 'nonterminal intent', seed: "INSERT INTO intents VALUES ('intent','PLANNED','account')" },
    ...['PENDING', 'ACTIVE'].map((state) => ({
      name: `${state} cycle`,
      seed: `INSERT INTO autonomous_cycles VALUES ('${state}')`,
    })),
    {
      name: 'ledger quantity without cost',
      seed: "INSERT INTO accounting_transactions VALUES ('account','SPY',1,0,'event'); INSERT INTO accounting_receipts VALUES ('event','receipt')",
    },
    {
      name: 'ledger cost without quantity',
      seed: "INSERT INTO accounting_transactions VALUES ('account','SPY',0,1,'event'); INSERT INTO accounting_receipts VALUES ('event','receipt')",
    },
    { name: 'posted inventory debit', seed: "INSERT INTO broker_inventory_debits VALUES ('account','SPY',1,1,true)" },
    {
      name: 'latest broker position is nonflat',
      seed: "INSERT INTO position_snapshots VALUES ('account',0,clock_timestamp()-interval '1 second','old'),('account',1,clock_timestamp(),'latest')",
    },
    {
      name: 'unreceipted transaction',
      seed: "INSERT INTO accounting_transactions VALUES ('account','SPY',0,0,'event')",
    },
    { name: 'unaccounted fill', seed: "INSERT INTO fills VALUES ('event')" },
    ...['NEW', 'PENDING', 'PARTIALLY_FILLED', 'HELD'].map((status) => ({
      name: `${status} latest order`,
      seed: `INSERT INTO orders VALUES ('account','order','${status}','event'); INSERT INTO broker_events VALUES ('event',1)`,
    })),
    {
      name: 'unexpired unresolved inference claim',
      seed: "INSERT INTO jev_evaluation_requests VALUES ('request',jsonb_build_object('expiresAt',clock_timestamp()+interval '1 hour'))",
    },
  ]

  const reconciliationBlockers = [
    { name: 'missing reconciliation', seed: 'DELETE FROM reconciliations' },
    { name: 'another account reconciliation', seed: "UPDATE reconciliations SET account_id='another-account'" },
    { name: 'nonexact reconciliation', seed: "UPDATE reconciliations SET status='DISCREPANCY'" },
    { name: 'null reconciliation time', seed: 'UPDATE reconciliations SET reconciled_at=NULL' },
    {
      name: 'stale reconciliation',
      seed: `UPDATE reconciliations SET reconciled_at=clock_timestamp()-interval '${freshnessSeconds + 1} seconds'`,
    },
    {
      name: 'future reconciliation',
      seed: "UPDATE reconciliations SET reconciled_at=clock_timestamp()+interval '1 hour'",
    },
    {
      name: 'reconciliation before latest account mutation',
      seed: "UPDATE reconciliations SET reconciled_at=clock_timestamp()-interval '1 second'; INSERT INTO intents VALUES ('intent','TERMINAL','account'); INSERT INTO mutation_events VALUES ('intent',clock_timestamp())",
    },
    {
      name: 'newer nonexact reconciliation after an exact one',
      seed: "INSERT INTO reconciliations VALUES ('account','DISCREPANCY',clock_timestamp(),'newer')",
    },
  ]

  const preservedStates = [
    {
      name: 'operator hold',
      seed: "UPDATE authority_state SET effective='OBSERVE',kill_state='ACTIVE',reason='OPERATOR_HOLD'",
    },
    {
      name: 'unrelated system restriction',
      seed: "UPDATE authority_state SET effective='OBSERVE',kill_state='ACTIVE',reason='BLOCKED_RECONCILIATION_DISCREPANCY'",
    },
    {
      name: 'existing cutover restriction',
      seed: "UPDATE authority_state SET effective='OBSERVE',kill_state='ACTIVE',reason='BLOCKED_STRATEGY_PROTOCOL_CUTOVER'",
    },
    { name: 'clear OBSERVE authority', seed: "UPDATE authority_state SET maximum='OBSERVE',effective='OBSERVE'" },
    { name: 'another strategy name', seed: "UPDATE authority_generations SET strategy_name='other-strategy'" },
    {
      name: 'another protocol version',
      seed: "UPDATE authority_generations SET strategy_parameter_schema_version='bayn.jev.protocol.v37'",
    },
    {
      name: 'another behavior hash',
      seed: `UPDATE authority_generations SET strategy_behavior_hash='${'0'.repeat(64)}'`,
    },
    {
      name: 'another parameter hash',
      seed: `UPDATE authority_generations SET strategy_parameter_hash='${'0'.repeat(64)}'`,
    },
    {
      name: 'another protocol hash',
      seed: `UPDATE authority_generations SET strategy_protocol_hash='${'0'.repeat(64)}'`,
    },
  ]

  const unsettledHistory = `
  INSERT INTO intents VALUES ('unresolved-intent','PLANNED','account');
  INSERT INTO autonomous_cycles VALUES ('ACTIVE');
  INSERT INTO accounting_transactions VALUES ('account','SPY',1,1,'unreceipted-event');
  INSERT INTO fills VALUES ('unaccounted-fill');
  INSERT INTO position_snapshots VALUES ('account',1,clock_timestamp(),'held-position');
  INSERT INTO broker_events VALUES ('open-order-event',1);
  INSERT INTO orders VALUES ('account','open-order','NEW','open-order-event');
  INSERT INTO jev_evaluation_requests VALUES ('unresolved-request',jsonb_build_object('expiresAt',clock_timestamp()+interval '1 hour'));
  DELETE FROM reconciliations`

  integration(`${schemaVersion} native OBSERVE cutover`, () => {
    const runtime = ManagedRuntime.make(makePostgres(url))
    beforeAll(() => {
      const parsed = new URL(url)
      if (!['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname) || !parsed.pathname.endsWith('_test'))
        throw new Error('Effective-entry cutover tests require an isolated local _test database')
    })
    afterAll(async () => runtime.dispose())

    test('restricts only current authority, preserves retained evidence and is idempotent', async () => {
      await runtime.runPromise(
        withGuardFixture(
          `INSERT INTO authority_generations SELECT 'historical',account_id,strategy_name,'bayn.jev.protocol.v37',strategy_behavior_hash,strategy_parameter_hash,strategy_protocol_hash FROM authority_generations;
         INSERT INTO intents VALUES ('intent','TERMINAL','account');
         INSERT INTO autonomous_cycles VALUES ('BLOCKED');
         INSERT INTO accounting_transactions VALUES ('account','SPY',10,100,'event');
         INSERT INTO accounting_receipts VALUES ('event','receipt');
         INSERT INTO fills VALUES ('event');
         INSERT INTO broker_inventory_debits VALUES ('account','SPY',10,100,true);
         INSERT INTO position_snapshots VALUES ('account',1,clock_timestamp()-interval '1 second','old'),('account',0,clock_timestamp(),'latest');
         INSERT INTO broker_events VALUES ('order-opened',1),('order-filled',2);
         INSERT INTO orders VALUES ('account','order','NEW','order-opened'),('account','order','FILLED','order-filled');
         INSERT INTO mutation_events VALUES ('intent',clock_timestamp()-interval '1 second');
         UPDATE authority_state SET updated_at=clock_timestamp()+interval '1 second'`,
          Effect.gen(function* () {
            const sql = yield* PgClient.PgClient
            const before = yield* readState
            const retained = yield* readRetainedRows
            yield* effectiveEntryObserveCutover
            const restricted = yield* readState
            expect(restricted).toMatchObject({
              generationHash: before.generationHash,
              maximum: 'PAPER',
              effective: 'OBSERVE',
              kill: 'ACTIVE',
              reason: 'BLOCKED_STRATEGY_PROTOCOL_CUTOVER',
              version: '18',
            })
            expect(Date.parse(restricted.updatedAt)).toBeGreaterThanOrEqual(Date.parse(before.updatedAt) + 1)
            expect(yield* readRetainedRows).toEqual(retained)
            yield* effectiveEntryObserveCutover
            expect(yield* readState).toEqual(restricted)
            expect(yield* readRetainedRows).toEqual(retained)
            expect(yield* sql`SELECT count(*)::integer AS generations FROM authority_generations`).toEqual([
              { generations: 2 },
            ])
          }),
        ),
      )
    })

    test.each([...blockers, ...reconciliationBlockers.map(({ name, seed }) => ({ name: `PAPER: ${name}`, seed }))])(
      '$name rejects before changing authority or retained evidence',
      async ({ seed }) => {
        await runtime.runPromise(
          withGuardFixture(
            seed,
            Effect.gen(function* () {
              const sql = yield* PgClient.PgClient
              const before = yield* readState
              const retained = yield* readRetainedRows
              const result = yield* sql.withTransaction(effectiveEntryObserveCutover).pipe(Effect.result)
              expect(Result.isFailure(result)).toBe(true)
              if (Result.isFailure(result))
                expect(result.failure).toMatchObject({
                  reason: { cause: { code: '55000', message: rejectionMessage } },
                })
              expect(yield* readState).toEqual(before)
              expect(yield* readRetainedRows).toEqual(retained)
            }),
          ),
        )
      },
    )

    test.each([
      ...preservedStates.map(({ name, seed }) => ({
        name: `${name} with unsettled history`,
        seed: `${seed}; ${unsettledHistory}`,
      })),
      ...reconciliationBlockers.map(({ name, seed }) => ({
        name: `clear OBSERVE: ${name}`,
        seed: `UPDATE authority_state SET maximum='OBSERVE',effective='OBSERVE'; ${seed}`,
      })),
    ])('$name remains unchanged without applying a PAPER-only guard', async ({ seed }) => {
      await runtime.runPromise(
        withGuardFixture(
          seed,
          Effect.gen(function* () {
            const before = yield* readState
            const retained = yield* readRetainedRows
            yield* effectiveEntryObserveCutover
            expect(yield* readState).toEqual(before)
            expect(yield* readRetainedRows).toEqual(retained)
          }),
        ),
      )
    })

    test.each([
      {
        name: 'expired unresolved claim',
        seed: "INSERT INTO jev_evaluation_requests VALUES ('request',jsonb_build_object('expiresAt',clock_timestamp()-interval '1 second'))",
      },
      {
        name: 'resolved unexpired claim',
        seed: "INSERT INTO jev_evaluation_requests VALUES ('request',jsonb_build_object('expiresAt',clock_timestamp()+interval '1 hour')); INSERT INTO jev_evaluation_resolutions VALUES ('request')",
      },
      {
        name: 'resolved historical claim without a current expiry codec',
        seed: "INSERT INTO jev_evaluation_requests VALUES ('request','{\"expiresAt\":\"retained-old-codec\"}'); INSERT INTO jev_evaluation_resolutions VALUES ('request')",
      },
      {
        name: 'unposted inventory debit',
        seed: "INSERT INTO broker_inventory_debits VALUES ('account','SPY',10,100,false)",
      },
      {
        name: 'unrelated account mutation after reconciliation',
        seed: "INSERT INTO intents VALUES ('intent','TERMINAL','another-account'); INSERT INTO mutation_events VALUES ('intent',clock_timestamp())",
      },
    ])('$name does not prevent a settled restriction', async ({ seed }) => {
      await runtime.runPromise(
        withGuardFixture(
          seed,
          Effect.gen(function* () {
            const retained = yield* readRetainedRows
            yield* effectiveEntryObserveCutover
            expect(yield* readState).toMatchObject({ effective: 'OBSERVE', kill: 'ACTIVE', version: '18' })
            expect(yield* readRetainedRows).toEqual(retained)
          }),
        ),
      )
    })

    test('admits an uninitialized database without inventing authority or reconciliation', async () => {
      await runtime.runPromise(
        withGuardFixture(
          'DELETE FROM authority_state; DELETE FROM authority_generations; DELETE FROM reconciliations',
          Effect.gen(function* () {
            const sql = yield* PgClient.PgClient
            const retained = yield* readRetainedRows
            yield* effectiveEntryObserveCutover
            expect(yield* sql`SELECT * FROM authority_state`).toEqual([])
            expect(yield* readRetainedRows).toEqual(retained)
          }),
        ),
      )
    })

    test('migrated authority recovers through native OBSERVE only after fresh reconciliation', async () => {
      // Guard queries are prepared against temporary tables. Recovery uses a fresh connection to the real tables.
      await withPriorSchema(
        migrationId,
        Effect.gen(function* () {
          const sql = yield* PgClient.PgClient
          yield* sql.withTransaction(effectiveEntryObserveCutover)
          const broker = Result.getOrThrow(
            makeBrokerIdentity({
              schemaVersion: 'bayn.broker-identity.v2',
              provider: BrokerProvider.Alpaca,
              environment: BrokerEnvironment.Sandbox,
              accountId: 'effective-entry-cutover-test',
            }),
          )
          const original = hash('effective-entry-root')
          const paper = hash('effective-entry-v38-paper')
          const successor = hash('effective-entry-observe-successor')
          const authority = makeAuthorityPostgres(sql)
          const { ensureAuthorityGeneration: ensure } = makeObserveAuthorityInterpreter(sql, authority, broker)
          yield* ensure({ generationHash: original, maximum: Authority.Observe })
          const reconcile = (label: string) =>
            Effect.gen(function* () {
              yield* sql`INSERT INTO position_snapshots(snapshot_id,schema_version,account_id,source_hash,content_hash,position_count,observed_at)
              VALUES(${hash(`${label}-positions`)},'bayn.paper-position-snapshot.v1',${broker.accountId},${hash(label)},${hash(label)},0,clock_timestamp())`
              yield* sql`INSERT INTO reconciliations(reconciliation_id,schema_version,account_id,expected_hash,observed_hash,content_hash,status,discrepancies,reconciled_at)
              VALUES(${hash(label)},'bayn.paper-reconciliation.v1',${broker.accountId},${hash(label)},${hash(label)},${hash(label)},'EXACT','[]'::jsonb,clock_timestamp())`
            })
          yield* reconcile('effective-entry-before')
          yield* sql`INSERT INTO authority_generations(generation_hash,schema_version,activation_schema_version,
          previous_generation_hash,maximum,authority_version,broker_identity_schema_version,broker_identity_hash,
          broker_provider,broker_environment,activation_source_revision,activation_image_repository,
          activation_image_digest,strategy_name,strategy_behavior_hash,strategy_parameter_hash,
          strategy_parameter_schema_version,account_id,risk_policy_hash,proof_plan_hash,reconciliation_id,
          reconciliation_content_hash,research_plan_hash,strategy_protocol_hash,activated_at)
          VALUES(${paper},'bayn.authority-generation-history.v1','bayn.paper-authority-generation.v3',
            ${original},'PAPER',2,${broker.schemaVersion},${broker.identityHash},${broker.provider},${broker.environment},
            ${'1'.repeat(40)},'registry.example/bayn',${`sha256:${'2'.repeat(64)}`},'jev',${behaviorHash},${parameterHash},
            ${schemaVersion},${broker.accountId},${hash('risk')},${hash('plan')},${hash('effective-entry-before')},
            ${hash('effective-entry-before')},${hash('research')},${protocolHash},clock_timestamp())`
          yield* sql`UPDATE authority_state SET generation_hash=${paper},maximum='PAPER',effective='PAPER',kill_state='CLEAR',
          reason=NULL,version=2,updated_at=(SELECT activated_at FROM authority_generations WHERE generation_hash=${paper}) WHERE singleton`
          const retained =
            yield* sql`SELECT to_jsonb(g)::text AS generation FROM authority_generations g ORDER BY generation_hash`
          yield* sql.withTransaction(effectiveEntryObserveCutover)
          const restricted = yield* readState
          expect(restricted).toMatchObject({
            generationHash: paper,
            maximum: 'PAPER',
            effective: 'OBSERVE',
            kill: 'ACTIVE',
            version: '3',
            reason: 'BLOCKED_STRATEGY_PROTOCOL_CUTOVER',
          })
          expect(
            yield* sql`SELECT to_jsonb(g)::text AS generation FROM authority_generations g ORDER BY generation_hash`,
          ).toEqual(retained)
          yield* sql.withTransaction(effectiveEntryObserveCutover)
          expect(yield* readState).toEqual(restricted)
          const premature = yield* ensure({ generationHash: successor, maximum: Authority.Observe }).pipe(Effect.result)
          expect(Result.isFailure(premature)).toBe(true)
          expect(yield* readState).toEqual(restricted)
          yield* reconcile('effective-entry-after')
          const recovered = yield* ensure({ generationHash: successor, maximum: Authority.Observe })
          expect(recovered).toMatchObject({
            generationHash: successor,
            maximum: Authority.Observe,
            effective: Authority.Observe,
            kill: 'CLEAR',
            version: 4,
          })
          expect(yield* ensure({ generationHash: successor, maximum: Authority.Observe })).toEqual(recovered)
          expect(
            yield* sql`SELECT to_jsonb(g)::text AS generation FROM authority_generations g WHERE generation_hash IN (${original},${paper}) ORDER BY generation_hash`,
          ).toEqual(retained)
          expect(
            yield* sql`SELECT previous_generation_hash,account_id,broker_identity_hash FROM authority_generations WHERE generation_hash=${successor}`,
          ).toEqual([
            {
              previous_generation_hash: paper,
              account_id: broker.accountId,
              broker_identity_hash: broker.identityHash,
            },
          ])
        }),
      )
    }, 30_000)
  })
}

const protocolCutovers = [
  {
    migrationId: 241,
    predecessor: retainedJevProtocolV45Document,
    successor: retainedJevProtocolV46Document,
    cutover: v46ProtocolCutover,
  },
  {
    migrationId: 244,
    predecessor: retainedJevProtocolV46Document,
    successor: retainedJevProtocolV47Document,
    cutover: v47ProtocolCutover,
  },
  {
    migrationId: 248,
    predecessor: retainedJevProtocolV47Document,
    successor: retainedJevProtocolV49Document,
    cutover: v49ProtocolCutover,
  },
  {
    migrationId: 250,
    predecessor: retainedJevProtocolV49Document,
    successor: defaultJevProtocolDocument,
    cutover: v50ProtocolCutover,
  },
  {
    migrationId: 253,
    predecessor: defaultJevProtocolDocument,
    successor: candidateJevProtocolV52Document,
    cutover: v52ProtocolCutover,
  },
  {
    migrationId: 254,
    predecessor: candidateJevProtocolV52Document,
    successor: candidateJevProtocolV53Document,
    cutover: v53ProtocolCutover,
  },
  {
    migrationId: 255,
    predecessor: candidateJevProtocolV53Document,
    successor: candidateJevProtocolV54Document,
    cutover: v54ProtocolCutover,
  },
  {
    migrationId: 256,
    predecessor: candidateJevProtocolV54Document,
    successor: candidateJevProtocolV55Document,
    cutover: v55ProtocolCutover,
  },
  {
    migrationId: 257,
    predecessor: candidateJevProtocolV55Document,
    successor: candidateJevProtocolV56Document,
    cutover: v56ProtocolCutover,
  },
  {
    migrationId: 258,
    predecessor: candidateJevProtocolV56Document,
    successor: candidateJevProtocolV57Document,
    cutover: v57ProtocolCutover,
  },
  {
    migrationId: 259,
    predecessor: candidateJevProtocolV57Document,
    successor: candidateJevProtocolV58Document,
    cutover: v58ProtocolCutover,
  },
  {
    migrationId: 260,
    predecessor: candidateJevProtocolV58Document,
    successor: retainedMorningV59Document,
    cutover: v59ProtocolCutover,
  },
  {
    migrationId: 261,
    predecessor: retainedMorningV59Document,
    successor: retainedRollingV59Document,
    cutover: v59SessionSchedule,
  },
  {
    migrationId: 264,
    predecessor: retainedRollingV59Document,
    successor: retainedVetoV59Document,
    cutover: xenonPaperVetoes,
  },
  {
    migrationId: 265,
    predecessor: retainedVetoV59Document,
    successor: retainedReconciledV59Document,
    cutover: xenonReconciledBaskets,
  },
  {
    migrationId: 269,
    predecessor: retainedReconciledV59Document,
    successor: candidateJevProtocolV59Document,
    cutover: xenonMarketableEntryExecution,
  },
] as const

const checkProtocolCutover = ({ migrationId, predecessor, successor, cutover }: (typeof protocolCutovers)[number]) => {
  const version = successor.schemaVersion.split('.').at(-1)
  const priorVersion = predecessor.schemaVersion.split('.').at(-1)
  const hash = (value: string) => Result.getOrThrow(canonicalHashV1Result({ value }))
  const v44ParameterHash = Result.getOrThrow(canonicalHashV1Result(retainedJevProtocolV44Document))
  const v44ProtocolHash = Result.getOrThrow(
    makeStrategyProtocolHashResult({
      name: 'jev',
      behaviorHash: jevBehaviorHash,
      parameterHash: v44ParameterHash,
      parameterSchemaVersion: retainedJevProtocolV44Document.schemaVersion,
    }),
  )
  const priorParameterHash = Result.getOrThrow(canonicalHashV1Result(predecessor))
  const priorProtocolHash = Result.getOrThrow(
    makeStrategyProtocolHashResult({
      name: 'jev',
      behaviorHash: jevBehaviorHash,
      parameterHash: priorParameterHash,
      parameterSchemaVersion: predecessor.schemaVersion,
    }),
  )
  const nextParameterHash = Result.getOrThrow(canonicalHashV1Result(successor))
  const nextProtocolHash = Result.getOrThrow(
    makeStrategyProtocolHashResult({
      name: 'jev',
      behaviorHash: jevBehaviorHash,
      parameterHash: nextParameterHash,
      parameterSchemaVersion: successor.schemaVersion,
    }),
  )

  const makeBroker = (accountId: string) =>
    Result.getOrThrow(
      makeBrokerIdentity({
        schemaVersion: 'bayn.broker-identity.v2',
        provider: BrokerProvider.Alpaca,
        environment: BrokerEnvironment.Sandbox,
        accountId,
      }),
    )

  const seedObserveAndReconcile = (accountId: string, rootGenerationHash: string) =>
    Effect.gen(function* () {
      const sql = yield* PgClient.PgClient
      const broker = makeBroker(accountId)
      const authority = makeAuthorityPostgres(sql)
      const { ensureAuthorityGeneration } = makeObserveAuthorityInterpreter(sql, authority, broker)
      yield* ensureAuthorityGeneration({ generationHash: rootGenerationHash, maximum: Authority.Observe })
      const reconcile = (label: string) =>
        Effect.gen(function* () {
          yield* sql`INSERT INTO position_snapshots(snapshot_id,schema_version,account_id,source_hash,content_hash,position_count,observed_at)
            VALUES(${hash(`${label}-positions`)},'bayn.paper-position-snapshot.v1',${broker.accountId},${hash(label)},${hash(label)},0,clock_timestamp())`
          yield* sql`INSERT INTO reconciliations(reconciliation_id,schema_version,account_id,expected_hash,observed_hash,content_hash,status,discrepancies,reconciled_at)
            VALUES(${hash(label)},'bayn.paper-reconciliation.v1',${broker.accountId},${hash(label)},${hash(label)},${hash(label)},'EXACT','[]'::jsonb,clock_timestamp())`
        })
      yield* reconcile(`${accountId}-initial`)
      return { broker, ensureAuthorityGeneration, reconcile }
    })

  const insertPaperGeneration = (input: {
    readonly generationHash: string
    readonly previousGenerationHash: string
    readonly broker: ReturnType<typeof makeBroker>
    readonly reconciliationId: string
    readonly schemaVersion: string
    readonly parameterHash: string
    readonly protocolHash: string
    readonly version?: number
  }) =>
    Effect.gen(function* () {
      const sql = yield* PgClient.PgClient
      yield* sql`INSERT INTO authority_generations(generation_hash,schema_version,activation_schema_version,
        previous_generation_hash,maximum,authority_version,broker_identity_schema_version,broker_identity_hash,
        broker_provider,broker_environment,activation_source_revision,activation_image_repository,
        activation_image_digest,strategy_name,strategy_behavior_hash,strategy_parameter_hash,
        strategy_parameter_schema_version,account_id,risk_policy_hash,proof_plan_hash,reconciliation_id,
        reconciliation_content_hash,research_plan_hash,strategy_protocol_hash,activated_at)
        VALUES(${input.generationHash},'bayn.authority-generation-history.v1','bayn.paper-authority-generation.v3',
          ${input.previousGenerationHash},'PAPER',${input.version ?? 2},${input.broker.schemaVersion},
          ${input.broker.identityHash},${input.broker.provider},${input.broker.environment},
          ${'1'.repeat(40)},'registry.example/bayn',${`sha256:${'2'.repeat(64)}`},'jev',${jevBehaviorHash},
          ${input.parameterHash},${input.schemaVersion},${input.broker.accountId},${hash('risk')},${hash('plan')},
          ${input.reconciliationId},${input.reconciliationId},${hash('research')},${input.protocolHash},clock_timestamp())`
    })

  const readAuthorityState = Effect.gen(function* () {
    const sql = yield* PgClient.PgClient
    const rows = yield* sql<{
      readonly generationHash: string
      readonly maximum: string
      readonly effective: string
      readonly kill: string
      readonly reason: string | null
      readonly version: string
    }>`SELECT generation_hash AS "generationHash",maximum,effective,kill_state AS kill,reason,version::text AS version
      FROM authority_state`
    expect(rows).toHaveLength(1)
    const row = rows[0]
    if (row === undefined) throw new Error('Missing authority_state row')
    return row
  })

  const verifySchemaGuardsAdmitted = (broker: ReturnType<typeof makeBroker>, parentHash: string, reconId: string) =>
    Effect.gen(function* () {
      const sql = yield* PgClient.PgClient
      const nextGeneration = hash(`${broker.accountId}-cutover-paper`)
      yield* insertPaperGeneration({
        generationHash: nextGeneration,
        previousGenerationHash: parentHash,
        broker,
        reconciliationId: reconId,
        schemaVersion: successor.schemaVersion,
        parameterHash: nextParameterHash,
        protocolHash: nextProtocolHash,
        version: 9,
      })
      if (successor.schemaVersion === 'bayn.jev.protocol.v58' || successor.schemaVersion === 'bayn.jev.protocol.v59') {
        const [guard] = yield* sql<{
          readonly request: string
          readonly ratchet: string
          readonly stagedClaim: string
          readonly handoffFn: string
          readonly checkpointFn: string
          readonly expenseCountFn: string
        }>`
          SELECT pg_get_constraintdef(oid) AS request,
            pg_get_functiondef('enforce_jev_replaced_stop()'::regprocedure) AS ratchet,
            pg_get_functiondef('enforce_staged_dispatch_claim()'::regprocedure) AS "stagedClaim",
            pg_get_functiondef('enforce_entry_inference_handoff()'::regprocedure) AS "handoffFn",
            pg_get_functiondef('enforce_staged_checkpoint_handoff()'::regprocedure) AS "checkpointFn",
            pg_get_functiondef('inference_expense_source_needs_quotes(text)'::regprocedure) AS "expenseCountFn"
          FROM pg_constraint WHERE conrelid='jev_evaluation_requests'::regclass
            AND conname='jev_evaluation_requests_check'`
        expect(guard?.request).toContain(
          `'${successor.schemaVersion}'::text) THEN '${successor.equityPolicyHash}'::text`,
        )
        expect(guard?.ratchet).not.toContain(successor.schemaVersion)
        if (successor.schemaVersion === 'bayn.jev.protocol.v59') {
          expect(guard?.request).toContain(`'10'::jsonb`)
          expect(guard?.stagedClaim).not.toContain(successor.schemaVersion)
          expect(guard?.handoffFn).toContain('bayn.entry-handoff.v6')
          expect(guard?.checkpointFn).toContain('bayn.entry-handoff.v6')
          expect(guard?.expenseCountFn).toContain(successor.schemaVersion)
        }
      }
      const canonicalParameters = Result.getOrThrow(canonicalJsonV1Result(successor))
      const registrationJson = JSON.stringify({
        obligations: {
          configuration: {
            schemaVersion: 'bayn.qualification-runtime.v3',
            protocol: JSON.parse(canonicalParameters),
            strategyBinding: {
              schemaVersion: 'bayn.research-strategy-binding.v1',
              engine: 'JEV_V44',
              parameters: JSON.parse(canonicalParameters),
              strategy: {
                name: 'jev',
                behaviorHash: jevBehaviorHash,
                parameterHash: nextParameterHash,
                parameterSchemaVersion: successor.schemaVersion,
              },
              protocolHash: nextProtocolHash,
            },
          },
        },
        policies: [
          {
            policy: 'JEV',
            strategyHash: jevBehaviorHash,
            parametersHash: nextParameterHash,
            protocolHash: nextProtocolHash,
            strategyBinding: {
              schemaVersion: 'bayn.research-strategy-binding.v1',
              engine: 'JEV_V44',
              parameters: JSON.parse(canonicalParameters),
              strategy: {
                name: 'jev',
                behaviorHash: jevBehaviorHash,
                parameterHash: nextParameterHash,
                parameterSchemaVersion: successor.schemaVersion,
              },
              protocolHash: nextProtocolHash,
            },
          },
        ],
      })
      const [regCheck] = yield* sql<{ readonly valid: boolean }>`SELECT system_strategy_bound_registration_valid(
        ${registrationJson}::json
      ) AS valid`
      expect(regCheck?.valid).toBe(true)
    })

  beforeAll(() => {
    const parsed = new URL(url)
    if (!['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname) || !parsed.pathname.endsWith('_test'))
      throw new Error('protocol cutover tests require an isolated local _test database')
  })

  test('preserves a cutover-blocked OBSERVE state and admits the successor', async () => {
    await withPriorSchema(
      240,
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        const root = hash('cutover-live-root')
        const v44Paper = hash('cutover-live-v44-paper')
        const { broker } = yield* seedObserveAndReconcile('cutover-blocked-live', root)
        const reconId = hash('cutover-blocked-live-initial')
        yield* insertPaperGeneration({
          generationHash: v44Paper,
          previousGenerationHash: root,
          broker,
          reconciliationId: reconId,
          schemaVersion: retainedJevProtocolV44Document.schemaVersion,
          parameterHash: v44ParameterHash,
          protocolHash: v44ProtocolHash,
          version: 2,
        })
        yield* sql`UPDATE authority_state SET generation_hash=${v44Paper},maximum='PAPER',effective='PAPER',
          kill_state='CLEAR',reason=NULL,version=2,
          updated_at=(SELECT activated_at FROM authority_generations WHERE generation_hash=${v44Paper}) WHERE singleton`

        yield* sql.withTransaction(v45ProtocolCutover)
        yield* PgMigrator.run({
          loader: migrationLoader.pipe(Effect.map((rows) => rows.filter(([id]) => id > 240 && id < migrationId))),
          table: 'schema_migrations',
        })
        expect(yield* readAuthorityState).toEqual({
          generationHash: v44Paper,
          maximum: 'PAPER',
          effective: 'OBSERVE',
          kill: 'ACTIVE',
          reason: 'BLOCKED_STRATEGY_PROTOCOL_CUTOVER',
          version: '3',
        })

        // Operational blockers still fail closed even when already cutover-blocked
        const discrepancyFailure = yield* sql
          .withTransaction(
            Effect.gen(function* () {
              yield* sql`INSERT INTO reconciliations(reconciliation_id,schema_version,account_id,expected_hash,observed_hash,content_hash,status,discrepancies,reconciled_at)
                VALUES(${hash('cutover-live-discrepancy')},'bayn.paper-reconciliation.v1',${broker.accountId},${hash('d1')},${hash('d2')},${hash('d3')},'DISCREPANCY','[{"code":"CASH_MISMATCH"}]'::jsonb,clock_timestamp())`
              yield* cutover
            }),
          )
          .pipe(Effect.result)
        expect(Result.isFailure(discrepancyFailure)).toBe(true)
        if (Result.isFailure(discrepancyFailure))
          expect(discrepancyFailure.failure).toMatchObject({
            reason: {
              cause: {
                code: '55000',
                message: expect.stringContaining(`${version} protocol cutover requires terminal cycles`),
              },
            },
          })

        const openPosFailure = yield* sql
          .withTransaction(
            Effect.gen(function* () {
              yield* sql`INSERT INTO position_snapshots(snapshot_id,schema_version,account_id,source_hash,content_hash,position_count,observed_at)
                VALUES(${hash('cutover-live-open-pos')},'bayn.paper-position-snapshot.v1',${broker.accountId},${hash('p1')},${hash('p2')},1,clock_timestamp()+interval '1 millisecond')`
              yield* cutover
            }),
          )
          .pipe(Effect.result)
        expect(Result.isFailure(openPosFailure)).toBe(true)
        if (Result.isFailure(openPosFailure))
          expect(openPosFailure.failure).toMatchObject({
            reason: {
              cause: {
                code: '55000',
                message: expect.stringContaining(`${version} protocol cutover requires terminal cycles`),
              },
            },
          })

        yield* sql.withTransaction(cutover)
        expect(yield* readAuthorityState).toEqual({
          generationHash: v44Paper,
          maximum: 'PAPER',
          effective: 'OBSERVE',
          kill: 'ACTIVE',
          reason: 'BLOCKED_STRATEGY_PROTOCOL_CUTOVER',
          version: '3',
        })
        yield* verifySchemaGuardsAdmitted(broker, v44Paper, reconId)
      }),
    )
  }, 30_000)

  test('transitions cleanly from clear OBSERVE and rejects non-cutover kills or wrong PAPER generations', async () => {
    await withPriorSchema(
      migrationId,
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        const root = hash('cutover-observe-root')
        const v44Paper = hash('cutover-wrong-v44-paper')
        const { broker } = yield* seedObserveAndReconcile('cutover-clear-observe', root)
        const reconId = hash('cutover-clear-observe-initial')
        yield* insertPaperGeneration({
          generationHash: v44Paper,
          previousGenerationHash: root,
          broker,
          reconciliationId: reconId,
          schemaVersion: retainedJevProtocolV44Document.schemaVersion,
          parameterHash: v44ParameterHash,
          protocolHash: v44ProtocolHash,
          version: 2,
        })

        // Reject operator hold, unrelated system block, and clear v44 PAPER
        for (const badStateSql of [
          `UPDATE authority_state SET effective='OBSERVE',kill_state='ACTIVE',reason='OPERATOR_HOLD',version=version+1,updated_at=greatest(clock_timestamp(),updated_at+interval '1 millisecond') WHERE singleton`,
          `UPDATE authority_state SET effective='OBSERVE',kill_state='ACTIVE',reason='BLOCKED_RECONCILIATION_DISCREPANCY',version=version+1,updated_at=greatest(clock_timestamp(),updated_at+interval '1 millisecond') WHERE singleton`,
          `UPDATE authority_state SET generation_hash='${v44Paper}',maximum='PAPER',effective='PAPER',kill_state='CLEAR',reason=NULL,version=2,updated_at=(SELECT activated_at FROM authority_generations WHERE generation_hash='${v44Paper}') WHERE singleton`,
        ]) {
          const rejected = yield* sql
            .withTransaction(
              Effect.gen(function* () {
                yield* sql.unsafe(badStateSql)
                yield* cutover
              }),
            )
            .pipe(Effect.result)
          expect(Result.isFailure(rejected)).toBe(true)
          if (Result.isFailure(rejected))
            expect(rejected.failure).toMatchObject({
              reason: {
                cause: {
                  code: '55000',
                  message: `${version} protocol cutover requires clear OBSERVE authority, cutover-blocked OBSERVE authority, or an exact clear ${priorVersion} PAPER generation`,
                },
              },
            })
        }

        // Clear OBSERVE succeeds and admits the successor
        yield* sql.withTransaction(cutover)
        expect(yield* readAuthorityState).toEqual({
          generationHash: root,
          maximum: 'OBSERVE',
          effective: 'OBSERVE',
          kill: 'CLEAR',
          reason: null,
          version: '1',
        })
        yield* verifySchemaGuardsAdmitted(broker, root, reconId)
      }),
    )
  }, 30_000)

  test('settles the exact clear predecessor PAPER generation to cutover-blocked OBSERVE and recovers after fresh reconciliation', async () => {
    await withPriorSchema(
      migrationId,
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        const root = hash('cutover-prior-paper-root')
        const priorPaper = hash('cutover-prior-paper-active')
        const recovery = hash('cutover-prior-paper-successor')
        const { broker, ensureAuthorityGeneration, reconcile } = yield* seedObserveAndReconcile(
          'cutover-prior-paper',
          root,
        )
        const reconId = hash('cutover-prior-paper-initial')
        yield* insertPaperGeneration({
          generationHash: priorPaper,
          previousGenerationHash: root,
          broker,
          reconciliationId: reconId,
          schemaVersion: predecessor.schemaVersion,
          parameterHash: priorParameterHash,
          protocolHash: priorProtocolHash,
          version: 2,
        })
        yield* sql`UPDATE authority_state SET generation_hash=${priorPaper},maximum='PAPER',effective='PAPER',
          kill_state='CLEAR',reason=NULL,version=2,
          updated_at=(SELECT activated_at FROM authority_generations WHERE generation_hash=${priorPaper}) WHERE singleton`

        yield* sql.withTransaction(cutover)
        const settled = yield* readAuthorityState
        expect(settled).toEqual({
          generationHash: priorPaper,
          maximum: 'PAPER',
          effective: 'OBSERVE',
          kill: 'ACTIVE',
          reason: 'BLOCKED_STRATEGY_PROTOCOL_CUTOVER',
          version: '3',
        })
        yield* verifySchemaGuardsAdmitted(broker, priorPaper, reconId)

        // Premature recovery fails until a fresh reconciliation arrives
        const premature = yield* ensureAuthorityGeneration({
          generationHash: recovery,
          maximum: Authority.Observe,
        }).pipe(Effect.result)
        expect(Result.isFailure(premature)).toBe(true)
        yield* reconcile('cutover-prior-paper-after')
        const recovered = yield* ensureAuthorityGeneration({
          generationHash: recovery,
          maximum: Authority.Observe,
        })
        expect(recovered).toMatchObject({
          generationHash: recovery,
          maximum: Authority.Observe,
          effective: Authority.Observe,
          kill: 'CLEAR',
          version: 4,
        })
      }),
    )
  }, 30_000)
}

for (const scenario of protocolCutovers) {
  integration(`${scenario.successor.schemaVersion} migration ${scenario.migrationId} cutover`, () =>
    checkProtocolCutover(scenario),
  )
}

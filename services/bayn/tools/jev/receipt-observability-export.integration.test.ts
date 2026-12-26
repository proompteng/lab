import { randomUUID } from 'node:crypto'
import { expect, test } from 'bun:test'
import { NodeServices } from '@effect/platform-node'
import { PgClient } from '@effect/sql-pg'
import { Effect, Layer, Redacted, Result } from 'effect'

import { postgresMigrations } from '@/src/db/postgres-migrations'
import { PostgresClientLive } from '@/src/db/postgres-client'
import { candidateJevProtocolV58Identity, candidateJevProtocolV59Identity } from '@/src/jev/protocol'
import { v59EquityPolicyHash } from '@/src/jev/protocol-schema'
import {
  buildV59XenonJevRequest,
  V59_XENON_JEV_MODEL,
  V59_XENON_QUESTION_NAMES,
  type V59XenonJevResponse,
} from '@/src/jev/v59-xenon-jev-questions'
import { baynTestPostgresUrl } from '@/src/test-environment.test-support'
import { localPostgresTestUrl } from '@/tools/ci/postgres-test-databases'
import {
  computeAccountBindingHash,
  readJevReceiptObservabilityExport,
  renderJevReceiptObservabilityJson,
  renderJevReceiptObservabilityTsv,
} from '@/tools/jev/receipt-observability-export'

const postgresTest = baynTestPostgresUrl === undefined ? test.skip : test

const SYNTHETIC_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='

const h = (char: string) => char.repeat(64)

const makeBuiltRequest = (symbol: string, side: 'LONG' | 'SHORT') =>
  Result.getOrThrow(
    buildV59XenonJevRequest({
      features: {
        symbol,
        tag: 'P2_MID_SEMI',
        side,
        rawSignalValue: 18.5,
        atr10Bps: 210,
        volScale: 1.0,
        dvol10Usd: 500_000_000,
        tobUsd: 60_000,
        spreadBps: 1.1,
        wideRecovered: false,
        stopBps: 120,
      },
      pngBase64: SYNTHETIC_PNG_BASE64,
    }),
  )

const passingResponse: V59XenonJevResponse = {
  model: V59_XENON_JEV_MODEL,
  answers: {
    [V59_XENON_QUESTION_NAMES.chartIdentifiable]: { type: 'noul', noul: 0.76 },
    [V59_XENON_QUESTION_NAMES.tapeRegime]: {
      type: 'choice',
      choice: 'tight_compression',
      confidence: 0.8,
      probabilities: {
        erratic_whipsaw: 0,
        tight_compression: 0.85,
        orderly_directional: 0.15,
        climactic_exhaustion: 0,
      },
    },
    [V59_XENON_QUESTION_NAMES.vwapIdentifiable]: { type: 'noul', noul: 0.97 },
    [V59_XENON_QUESTION_NAMES.vwapPosture]: {
      type: 'choice',
      choice: 'aligned_favorable',
      confidence: 1,
      probabilities: { pinned_neutral: 0, aligned_adverse: 0, slicing_whipsaw: 0, aligned_favorable: 1 },
    },
    [V59_XENON_QUESTION_NAMES.catalystConfirmed]: { type: 'noul', noul: 0.42 },
    [V59_XENON_QUESTION_NAMES.favorableExcursion]: { type: 'noul', noul: 0.7 },
    [V59_XENON_QUESTION_NAMES.exhaustionChase]: { type: 'noul', noul: 0.04 },
    [V59_XENON_QUESTION_NAMES.adverseReversal]: { type: 'noul', noul: 0.05 },
    [V59_XENON_QUESTION_NAMES.brokenTape]: { type: 'noul', noul: 0.04 },
    [V59_XENON_QUESTION_NAMES.directionalConviction]: {
      type: 'score',
      score: 2.02,
      confidence: 0.75,
      probabilities: { '0': 0, '1': 0.14, '2': 0.7, '3': 0.16, '4': 0 },
    },
    [V59_XENON_QUESTION_NAMES.corridorClarity]: {
      type: 'score',
      score: 2.92,
      confidence: 0.12,
      probabilities: { '0': 0.02, '1': 0.14, '2': 0.16, '3': 0.24, '4': 0.44 },
    },
    [V59_XENON_QUESTION_NAMES.tapeQuality]: {
      type: 'score',
      score: 2.75,
      confidence: 0.68,
      probabilities: { '0': 0, '1': 0.01, '2': 0.29, '3': 0.63, '4': 0.07 },
    },
  },
  usage: { input_tokens: 1100, output_tokens: 80 },
}

const makeV59Req = (opts: {
  readonly requestId: string
  readonly cycleId: string
  readonly snapshotId: string
  readonly authorityGenerationHash: string
  readonly symbol: string
  readonly side: 'LONG' | 'SHORT'
  readonly observedAt: string
  readonly expiresAt: string
}) => ({
  schemaVersion: 'bayn.jev-evaluation-request.v3',
  requestId: opts.requestId,
  cycleId: opts.cycleId,
  authorityGenerationHash: opts.authorityGenerationHash,
  snapshotId: opts.snapshotId,
  symbol: opts.symbol,
  observedAt: opts.observedAt,
  expiresAt: opts.expiresAt,
  request: {
    protocol: { schemaVersion: 'bayn.jev.protocol.v59', equityPolicyHash: v59EquityPolicyHash },
    funding: { bidMicros: '135000000', askMicros: '135020000', capitalMicros: '93005280000' },
    numericalState: {
      session: { feed: 'iex', observedAt: opts.observedAt },
      candidate: { quote: { ageMs: 100 } },
      xenonCandidate: {
        schemaVersion: 'bayn.xenon-v59-candidate-context.v1',
        tag: 'P2_MID_SEMI',
        side: opts.side,
        stopBps: 120,
        entryPriceMicros: '135010000',
        stopPriceMicros: '133390000',
        lookbackStartMinute: 35,
        lookbackEndMinute: 45,
        originatingMinute: 45,
        signalMinute: 45,
        originatingBarCloseMicros: '135010000',
        visibleSessionVwap: [134.8],
        featureInputs: {
          symbol: opts.symbol,
          tag: 'P2_MID_SEMI',
          side: opts.side,
          rawSignalValue: 18.5,
          atr10Bps: 210,
          volScale: 1.0,
          dvol10Usd: 500_000_000,
          tobUsd: 60_000,
          spreadBps: 1.1,
          wideRecovered: false,
          stopBps: 120,
        },
      },
    },
  },
})

const makeV59Rec = (opts: {
  readonly requestId: string
  readonly receiptHash: string
  readonly built: ReturnType<typeof makeBuiltRequest>
  readonly startedAt: string
  readonly completedAt: string
}) => ({
  schemaVersion: 'bayn.jev-evaluation-receipt.v3',
  requestId: opts.requestId,
  receiptHash: opts.receiptHash,
  startedAt: opts.startedAt,
  completedAt: opts.completedAt,
  outcome: {
    status: 'COMPLETED',
    completion: {
      completedAt: opts.completedAt,
      handoff: {
        schemaVersion: 'bayn.entry-handoff.v6',
        requestId: opts.requestId,
        recordedAt: opts.startedAt,
        disposition: { status: 'READY', jevRequest: opts.built.request, jevRequestHash: opts.built.requestHash },
      },
      jev: {
        status: 'RECEIVED',
        inference: { startedAt: opts.startedAt, completedAt: opts.completedAt, response: passingResponse },
      },
    },
  },
})

postgresTest(
  'readJevReceiptObservabilityExport resolves cleanly against full Bayn PostgreSQL migrations',
  async () => {
    const url = localPostgresTestUrl(baynTestPostgresUrl)
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          yield* postgresMigrations
          const sql = yield* PgClient.PgClient
          const exported = yield* readJevReceiptObservabilityExport(sql, 'migration-schema-check', '2026-12-24')
          expect(exported).toMatchObject({
            schemaVersion: 'bayn.jev-receipt-observability-export.v2',
            sessionDate: '2026-12-24',
            accountBindingHash: computeAccountBindingHash('migration-schema-check'),
            rowCount: 0,
            coverage: {
              source: 'POSTGRES_REPEATABLE_READ',
              totalRows: 0,
              privateIdsRedacted: true,
            },
          })
        }),
      ).pipe(
        // @effect-diagnostics-next-line strictEffectProvide:off -- integration test owns PG layer
        Effect.provide(
          PostgresClientLive({
            operationTimeoutMs: 30_000,
            postgres: { url: Redacted.make(url.toString()), tls: false, caPath: '/unused' },
          }).pipe(Layer.provideMerge(NodeServices.layer)),
        ),
      ),
    )
  },
  60_000,
)

postgresTest(
  'enforces protective-fill isolation, multi-batch binding, window bounds, resolution, opposite-side, missing decision, and no-request identities in real PostgreSQL',
  async () => {
    const url = localPostgresTestUrl(baynTestPostgresUrl)
    const schema = `receipt_obs_${randomUUID().replaceAll('-', '')}`
    url.searchParams.set('options', `-c search_path=${schema}`)
    const accountId = 'CANARY_REAL_PG_ACCT_UUID'
    const foreignAccountId = 'CANARY_FOREIGN_ACCT_UUID'
    const authHash = h('a')
    const builtNvda = makeBuiltRequest('NVDA', 'LONG')
    const builtQqq = makeBuiltRequest('QQQ', 'LONG')
    const session = '2026-12-24'
    const observedAt = '2026-12-24T15:00:02.000Z'
    const startedAt = '2026-12-24T15:00:02.500Z'
    const recCompletedAt = '2026-12-24T15:00:03.000Z'
    const batchCompletedAt = '2026-12-24T15:00:03.200Z'
    const expiresAt = '2026-12-24T15:00:12.000Z'
    const validDecidedAt = '2026-12-24T15:00:04.000Z'

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const sql = yield* PgClient.PgClient
          yield* sql.unsafe(`CREATE SCHEMA ${schema}`)
          yield* Effect.addFinalizer(() => sql.unsafe(`DROP SCHEMA ${schema} CASCADE`).pipe(Effect.orDie))

          yield* sql`CREATE TABLE autonomous_cycles (
            cycle_id text PRIMARY KEY, account_id text, execution_session_date date, strategy_name text,
            strategy_protocol_hash text, state text, terminal_reason text, decision_hash text,
            created_at timestamptz, terminal_at timestamptz
          )`
          yield* sql`CREATE TABLE autonomous_cycle_shadow_decisions (
            cycle_id text, decision_hash text, schema_version text, document jsonb, created_at timestamptz
          )`
          yield* sql`CREATE TABLE jev_evaluation_requests (
            request_id text PRIMARY KEY, cycle_id text, authority_generation_hash text,
            snapshot_id text, symbol text, payload jsonb
          )`
          yield* sql`CREATE TABLE jev_evaluation_receipts (request_id text PRIMARY KEY, receipt_hash text, payload jsonb)`
          yield* sql`CREATE TABLE jev_evaluation_resolutions (request_id text PRIMARY KEY, resolution_hash text, payload jsonb)`
          yield* sql`CREATE TABLE jev_batch_plans (
            batch_id text PRIMARY KEY, cycle_id text, authority_generation_hash text, snapshot_id text, payload jsonb
          )`
          yield* sql`CREATE TABLE jev_batch_results (batch_id text PRIMARY KEY, result_hash text, payload jsonb)`
          yield* sql`CREATE TABLE intraday_candidate_observations (
            cycle_id text, observed_at timestamptz, payload jsonb
          )`
          yield* sql`CREATE TABLE intents (
            intent_id text PRIMARY KEY, account_id text, client_order_id text, cycle_id text, decision_hash text,
            symbol text, side text, quantity_atoms numeric, state text, terminal_outcome text,
            created_at timestamptz, updated_at timestamptz
          )`
          yield* sql`CREATE TABLE fills (
            event_id text PRIMARY KEY, account_id text, fill_id text, broker_order_id text, client_order_id text,
            intent_id text, symbol text, side text, quantity_atoms numeric, price_atoms numeric
          )`
          yield* sql`CREATE TABLE broker_events (event_id text PRIMARY KEY, account_id text, occurred_at timestamptz)`

          const insertCycle = (
            cycleId: string,
            acct: string,
            protoHash: string,
            state: string,
            reason: string | null,
            decisionHash: string | null,
          ) =>
            sql`INSERT INTO autonomous_cycles VALUES (
              ${cycleId}, ${acct}, ${session}::date, 'jev', ${protoHash}, ${state}, ${reason}, ${decisionHash},
              '2026-12-24T15:00:01.000Z'::timestamptz, '2026-12-24T15:35:00.000Z'::timestamptz
            )`

          const insertDecision = (opts: {
            cycleId: string
            decisionHash: string
            stratHash: string
            snapshotId: string
            batchId: string
            resultHash: string
            decidedAt: string
            selectedSymbols: readonly string[]
            targetWeights: Record<string, number>
            orderedIntentIds: readonly string[]
            requestIds: readonly string[]
            protocolSchemaVersion?: string
            equityPolicyHash?: string
          }) =>
            sql`INSERT INTO autonomous_cycle_shadow_decisions VALUES (
              ${opts.cycleId}, ${opts.decisionHash}, 'bayn.paper-cycle-decision.v2',
              ${sql.json({
                bindings: { strategyDecisionHash: opts.stratHash },
                orderedIntentIds: opts.orderedIntentIds,
                strategyDecision: {
                  observedAt,
                  decidedAt: opts.decidedAt,
                  snapshotId: opts.snapshotId,
                  selectedSymbols: opts.selectedSymbols,
                  entryPlanRejections: {},
                  targetWeights: opts.targetWeights,
                  evidence: {
                    observation: {
                      protocol: {
                        schemaVersion: opts.protocolSchemaVersion ?? 'bayn.jev.protocol.v59',
                        ...(opts.equityPolicyHash === undefined ? {} : { equityPolicyHash: opts.equityPolicyHash }),
                      },
                    },
                    batchPlan: {
                      batchId: opts.batchId,
                      authorityGenerationHash: authHash,
                      expiresAt,
                      candidates: opts.requestIds.map((rid) => ({ status: 'REQUESTED', request: { requestId: rid } })),
                    },
                    batchResult: { completedAt: batchCompletedAt, resultHash: opts.resultHash },
                  },
                },
                targetPlan: { status: 'PLANNED', reason: null },
              })},
              '2026-12-24T15:00:04.100Z'::timestamptz
            )`

          const insertReqRecBatch = (opts: {
            cycleId: string
            reqId: string
            snapId: string
            recHash: string
            resHash: string
            batchId: string
            resultHash: string
            symbol: string
            built: ReturnType<typeof makeBuiltRequest>
            resStatus?: 'RECORDED' | 'ABANDONED'
          }) =>
            Effect.gen(function* () {
              yield* sql`INSERT INTO jev_evaluation_requests VALUES (
                ${opts.reqId}, ${opts.cycleId}, ${authHash}, ${opts.snapId}, ${opts.symbol},
                ${sql.json(
                  makeV59Req({
                    requestId: opts.reqId,
                    cycleId: opts.cycleId,
                    snapshotId: opts.snapId,
                    authorityGenerationHash: authHash,
                    symbol: opts.symbol,
                    side: 'LONG',
                    observedAt,
                    expiresAt,
                  }),
                )}
              )`
              yield* sql`INSERT INTO jev_evaluation_receipts VALUES (
                ${opts.reqId}, ${opts.recHash},
                ${sql.json(
                  makeV59Rec({
                    requestId: opts.reqId,
                    receiptHash: opts.recHash,
                    built: opts.built,
                    startedAt,
                    completedAt: recCompletedAt,
                  }),
                )}
              )`
              const status = opts.resStatus ?? 'RECORDED'
              yield* sql`INSERT INTO jev_evaluation_resolutions VALUES (
                ${opts.reqId}, ${opts.resHash},
                ${sql.json(
                  status === 'RECORDED'
                    ? { status: 'RECORDED', receiptHash: opts.recHash }
                    : { status: 'ABANDONED', abandonedAt: '2026-12-24T15:00:12.500Z' },
                )}
              )`
              yield* sql`INSERT INTO jev_batch_plans VALUES (
                ${opts.batchId}, ${opts.cycleId}, ${authHash}, ${opts.snapId},
                ${sql.json({
                  expiresAt,
                  candidates: [{ status: 'REQUESTED', symbol: opts.symbol, request: { requestId: opts.reqId } }],
                })}
              )`
              yield* sql`INSERT INTO jev_batch_results VALUES (
                ${opts.batchId}, ${opts.resultHash},
                ${sql.json({
                  completedAt: batchCompletedAt,
                  candidates: [
                    {
                      status: 'RESOLVED',
                      symbol: opts.symbol,
                      requestId: opts.reqId,
                      receipt: { receiptHash: opts.recHash },
                      resolution:
                        status === 'RECORDED'
                          ? { status: 'RECORDED', receiptHash: opts.recHash }
                          : { status: 'ABANDONED', abandonedAt: '2026-12-24T15:00:12.500Z' },
                    },
                  ],
                })}
              )`
            })

          // Cycle 1: Bound snapshot + unbound snapshot + protective SELL sharing entry intent_id + rogue fills.
          const c1 = h('1')
          const c1Dec = h('2')
          const c1Strat = h('3')
          const c1BoundReq = '10'.padEnd(64, '0')
          const c1UnboundReq = '11'.padEnd(64, '0')
          const c1BoundSnap = '20'.padEnd(64, '0')
          const c1UnboundSnap = '21'.padEnd(64, '0')
          const c1BoundBatch = '30'.padEnd(64, '0')
          const c1UnboundBatch = '31'.padEnd(64, '0')
          const c1Intent = '40'.padEnd(64, '0')

          yield* insertCycle(c1, accountId, candidateJevProtocolV59Identity.protocolHash, 'COMPLETED', null, c1Dec)
          yield* insertDecision({
            cycleId: c1,
            decisionHash: c1Dec,
            stratHash: c1Strat,
            snapshotId: c1BoundSnap,
            batchId: c1BoundBatch,
            resultHash: '50'.padEnd(64, '0'),
            decidedAt: validDecidedAt,
            selectedSymbols: ['NVDA'],
            targetWeights: { NVDA: 0.25 },
            orderedIntentIds: [c1Intent],
            requestIds: [c1BoundReq],
            equityPolicyHash: v59EquityPolicyHash,
          })
          yield* insertReqRecBatch({
            cycleId: c1,
            reqId: c1BoundReq,
            snapId: c1BoundSnap,
            recHash: '60'.padEnd(64, '0'),
            resHash: '70'.padEnd(64, '0'),
            batchId: c1BoundBatch,
            resultHash: '50'.padEnd(64, '0'),
            symbol: 'NVDA',
            built: builtNvda,
          })
          yield* insertReqRecBatch({
            cycleId: c1,
            reqId: c1UnboundReq,
            snapId: c1UnboundSnap,
            recHash: '61'.padEnd(64, '0'),
            resHash: '71'.padEnd(64, '0'),
            batchId: c1UnboundBatch,
            resultHash: '51'.padEnd(64, '0'),
            symbol: 'NVDA',
            built: builtNvda,
          })
          yield* sql`INSERT INTO intents VALUES (
            ${c1Intent}, ${accountId}, 'CANARY_CID_ENTRY_1', ${c1}, ${c1Strat}, 'NVDA', 'BUY',
            100000000000, 'TERMINAL', 'FILLED',
            '2026-12-24T15:00:04.200Z'::timestamptz, '2026-12-24T15:01:00.000Z'::timestamptz
          )`
          yield* sql`INSERT INTO broker_events VALUES
            (${'e1'.padEnd(64, '0')}, ${accountId}, '2026-12-24T15:01:00.000Z'::timestamptz),
            (${'e2'.padEnd(64, '0')}, ${accountId}, '2026-12-24T15:34:00.000Z'::timestamptz),
            (${'e3'.padEnd(64, '0')}, ${accountId}, '2026-12-24T15:02:00.000Z'::timestamptz),
            (${'e4'.padEnd(64, '0')}, ${accountId}, '2026-12-24T15:03:00.000Z'::timestamptz),
            (${'e5'.padEnd(64, '0')}, ${foreignAccountId}, '2026-12-24T15:04:00.000Z'::timestamptz)`
          yield* sql`INSERT INTO fills VALUES
            (${'e1'.padEnd(64, '0')}, ${accountId}, 'CANARY_FILL_ENTRY_1', 'CANARY_BO_ENTRY_1', 'CANARY_CID_ENTRY_1', ${c1Intent}, 'NVDA', 'BUY', 100000000000, 135000000000),
            (${'e2'.padEnd(64, '0')}, ${accountId}, 'CANARY_FILL_EXIT_1', 'CANARY_BO_EXIT_1', 'CANARY_CID_PROTECTIVE_1', ${c1Intent}, 'NVDA', 'SELL', 100000000000, 139000000000),
            (${'e3'.padEnd(64, '0')}, ${accountId}, 'CANARY_FILL_ROGUE_CID', 'CANARY_BO_2', 'CANARY_CID_ROGUE', ${c1Intent}, 'NVDA', 'BUY', 50000000000, 140000000000),
            (${'e4'.padEnd(64, '0')}, ${accountId}, 'CANARY_FILL_WRONG_SYM', 'CANARY_BO_3', 'CANARY_CID_ENTRY_1', ${c1Intent}, 'MSFT', 'BUY', 50000000000, 140000000000),
            (${'e5'.padEnd(64, '0')}, ${foreignAccountId}, 'CANARY_FILL_FOREIGN', 'CANARY_BO_4', 'CANARY_CID_ENTRY_1', ${c1Intent}, 'NVDA', 'BUY', 50000000000, 140000000000)`

          // Cycle 2: Decision before batch completion.
          const c2 = h('4')
          yield* insertCycle(
            c2,
            accountId,
            candidateJevProtocolV59Identity.protocolHash,
            'COMPLETED',
            null,
            '22'.padEnd(64, '0'),
          )
          yield* insertDecision({
            cycleId: c2,
            decisionHash: '22'.padEnd(64, '0'),
            stratHash: '32'.padEnd(64, '0'),
            snapshotId: '23'.padEnd(64, '0'),
            batchId: '33'.padEnd(64, '0'),
            resultHash: '53'.padEnd(64, '0'),
            decidedAt: '2026-12-24T15:00:03.100Z',
            selectedSymbols: ['NVDA'],
            targetWeights: { NVDA: 0.25 },
            orderedIntentIds: [],
            requestIds: ['12'.padEnd(64, '0')],
          })
          yield* insertReqRecBatch({
            cycleId: c2,
            reqId: '12'.padEnd(64, '0'),
            snapId: '23'.padEnd(64, '0'),
            recHash: '62'.padEnd(64, '0'),
            resHash: '72'.padEnd(64, '0'),
            batchId: '33'.padEnd(64, '0'),
            resultHash: '53'.padEnd(64, '0'),
            symbol: 'NVDA',
            built: builtNvda,
          })

          // Cycle 3: Decision at exact expiry.
          const c3 = h('5')
          yield* insertCycle(
            c3,
            accountId,
            candidateJevProtocolV59Identity.protocolHash,
            'COMPLETED',
            null,
            '24'.padEnd(64, '0'),
          )
          yield* insertDecision({
            cycleId: c3,
            decisionHash: '24'.padEnd(64, '0'),
            stratHash: '34'.padEnd(64, '0'),
            snapshotId: '25'.padEnd(64, '0'),
            batchId: '35'.padEnd(64, '0'),
            resultHash: '55'.padEnd(64, '0'),
            decidedAt: expiresAt,
            selectedSymbols: ['NVDA'],
            targetWeights: { NVDA: 0.25 },
            orderedIntentIds: [],
            requestIds: ['13'.padEnd(64, '0')],
          })
          yield* insertReqRecBatch({
            cycleId: c3,
            reqId: '13'.padEnd(64, '0'),
            snapId: '25'.padEnd(64, '0'),
            recHash: '63'.padEnd(64, '0'),
            resHash: '73'.padEnd(64, '0'),
            batchId: '35'.padEnd(64, '0'),
            resultHash: '55'.padEnd(64, '0'),
            symbol: 'NVDA',
            built: builtNvda,
          })

          // Cycle 4: Abandoned resolution with receipt payload present.
          const c4 = h('6')
          yield* insertCycle(
            c4,
            accountId,
            candidateJevProtocolV59Identity.protocolHash,
            'COMPLETED',
            null,
            '26'.padEnd(64, '0'),
          )
          yield* insertDecision({
            cycleId: c4,
            decisionHash: '26'.padEnd(64, '0'),
            stratHash: '36'.padEnd(64, '0'),
            snapshotId: '27'.padEnd(64, '0'),
            batchId: '37'.padEnd(64, '0'),
            resultHash: '57'.padEnd(64, '0'),
            decidedAt: validDecidedAt,
            selectedSymbols: ['NVDA'],
            targetWeights: { NVDA: 0.25 },
            orderedIntentIds: [],
            requestIds: ['14'.padEnd(64, '0')],
          })
          yield* insertReqRecBatch({
            cycleId: c4,
            reqId: '14'.padEnd(64, '0'),
            snapId: '27'.padEnd(64, '0'),
            recHash: '64'.padEnd(64, '0'),
            resHash: '74'.padEnd(64, '0'),
            batchId: '37'.padEnd(64, '0'),
            resultHash: '57'.padEnd(64, '0'),
            symbol: 'NVDA',
            built: builtNvda,
            resStatus: 'ABANDONED',
          })

          // Cycle 5: Opposite-side intent (SELL intent for LONG candidate).
          const c5 = h('7')
          const c5Intent = '45'.padEnd(64, '0')
          yield* insertCycle(
            c5,
            accountId,
            candidateJevProtocolV59Identity.protocolHash,
            'COMPLETED',
            null,
            '28'.padEnd(64, '0'),
          )
          yield* insertDecision({
            cycleId: c5,
            decisionHash: '28'.padEnd(64, '0'),
            stratHash: '38'.padEnd(64, '0'),
            snapshotId: '29'.padEnd(64, '0'),
            batchId: '39'.padEnd(64, '0'),
            resultHash: '59'.padEnd(64, '0'),
            decidedAt: validDecidedAt,
            selectedSymbols: ['QQQ'],
            targetWeights: { QQQ: 0.25 },
            orderedIntentIds: [c5Intent],
            requestIds: ['15'.padEnd(64, '0')],
          })
          yield* insertReqRecBatch({
            cycleId: c5,
            reqId: '15'.padEnd(64, '0'),
            snapId: '29'.padEnd(64, '0'),
            recHash: '65'.padEnd(64, '0'),
            resHash: '75'.padEnd(64, '0'),
            batchId: '39'.padEnd(64, '0'),
            resultHash: '59'.padEnd(64, '0'),
            symbol: 'QQQ',
            built: builtQqq,
          })
          yield* sql`INSERT INTO intents VALUES (
            ${c5Intent}, ${accountId}, 'CANARY_CID_OPP_1', ${c5}, ${'38'.padEnd(64, '0')}, 'QQQ', 'SELL',
            100000000000, 'TERMINAL', 'FILLED',
            '2026-12-24T15:00:04.200Z'::timestamptz, '2026-12-24T15:01:00.000Z'::timestamptz
          )`

          // Cycle 6: Missing decision with passing v59 receipt.
          const c6 = h('8')
          yield* insertCycle(
            c6,
            accountId,
            candidateJevProtocolV59Identity.protocolHash,
            'BLOCKED',
            'BLOCKED_UNUSED_ENTRY_EXPIRED',
            null,
          )
          yield* insertReqRecBatch({
            cycleId: c6,
            reqId: '16'.padEnd(64, '0'),
            snapId: '2a'.padEnd(64, '0'),
            recHash: '66'.padEnd(64, '0'),
            resHash: '76'.padEnd(64, '0'),
            batchId: '3a'.padEnd(64, '0'),
            resultHash: '5a'.padEnd(64, '0'),
            symbol: 'NVDA',
            built: builtNvda,
          })

          // Cycle 7: No-request v59 cycle retains protocol identity.
          const c7 = h('9')
          yield* insertCycle(
            c7,
            accountId,
            candidateJevProtocolV59Identity.protocolHash,
            'BLOCKED',
            'BLOCKED_UNUSED_ENTRY_EXPIRED',
            null,
          )

          // Cycle 8: No-request v58 deterministic selection with entry BUY + protective SELL sharing intent_id.
          const c8 = '88'.padEnd(64, '0')
          const c8Intent = '48'.padEnd(64, '0')
          yield* insertCycle(
            c8,
            accountId,
            candidateJevProtocolV58Identity.protocolHash,
            'COMPLETED',
            null,
            '2b'.padEnd(64, '0'),
          )
          yield* insertDecision({
            cycleId: c8,
            decisionHash: '2b'.padEnd(64, '0'),
            stratHash: '3b'.padEnd(64, '0'),
            snapshotId: '2c'.padEnd(64, '0'),
            batchId: '3c'.padEnd(64, '0'),
            resultHash: '5c'.padEnd(64, '0'),
            decidedAt: validDecidedAt,
            selectedSymbols: ['AAPL'],
            targetWeights: { AAPL: 0.25 },
            orderedIntentIds: [c8Intent],
            requestIds: [],
            protocolSchemaVersion: 'bayn.jev.protocol.v58',
          })
          yield* sql`INSERT INTO intents VALUES (
            ${c8Intent}, ${accountId}, 'CANARY_CID_V58_ENTRY', ${c8}, ${'3b'.padEnd(64, '0')}, 'AAPL', 'BUY',
            50000000000, 'TERMINAL', 'FILLED',
            '2026-12-24T15:00:04.200Z'::timestamptz, '2026-12-24T15:01:00.000Z'::timestamptz
          )`
          yield* sql`INSERT INTO broker_events VALUES
            (${'e8'.padEnd(64, '0')}, ${accountId}, '2026-12-24T15:05:00.000Z'::timestamptz),
            (${'e9'.padEnd(64, '0')}, ${accountId}, '2026-12-24T15:40:00.000Z'::timestamptz)`
          yield* sql`INSERT INTO fills VALUES
            (${'e8'.padEnd(64, '0')}, ${accountId}, 'CANARY_FILL_V58_BUY', 'CANARY_BO_V58_1', 'CANARY_CID_V58_ENTRY', ${c8Intent}, 'AAPL', 'BUY', 50000000000, 220000000000),
            (${'e9'.padEnd(64, '0')}, ${accountId}, 'CANARY_FILL_V58_SELL', 'CANARY_BO_V58_2', 'CANARY_CID_V58_EXIT', ${c8Intent}, 'AAPL', 'SELL', 50000000000, 225000000000)`

          // Foreign account cycle must never appear.
          yield* insertCycle(
            'ff'.padEnd(64, '0'),
            foreignAccountId,
            candidateJevProtocolV59Identity.protocolHash,
            'COMPLETED',
            null,
            null,
          )

          const exported = yield* readJevReceiptObservabilityExport(sql, accountId, session)
          const byReq = new Map(exported.rows.filter((r) => r.requestId !== '').map((r) => [r.requestId, r]))
          const byCycleNoReq = new Map(exported.rows.filter((r) => r.requestId === '').map((r) => [r.cycleId, r]))

          // 1a. Bound snapshot: ONLY entry BUY 100 @ 135 at 15:01 (protective SELL & rogue fills excluded).
          expect(byReq.get(c1BoundReq)).toMatchObject({
            jevApprovalStatus: 'APPROVED',
            decisionSelected: true,
            pairingOutcome: 'APPROVED_FILLED',
            entryFillCount: 1,
            entryFilledQuantityAtoms: '100000000000',
            entryFillVwapPriceAtoms: '135000000000',
            firstFillAt: '2026-12-24T15:01:00.000Z',
            lastFillAt: '2026-12-24T15:01:00.000Z',
          })
          // 1b. Unbound snapshot: zero decision/fill attribution.
          expect(byReq.get(c1UnboundReq)).toMatchObject({
            jevApprovalStatus: 'UNBOUND_TO_DECISION',
            decisionSelected: false,
            pairingOutcome: 'UNBOUND_SNAPSHOT',
            entryIntentId: null,
            entryFilledQuantityAtoms: null,
            decidedAt: null,
            decisionLagMs: null,
          })
          // 2. Decision before batch completion.
          expect(byReq.get('12'.padEnd(64, '0'))).toMatchObject({
            jevApprovalStatus: 'OUTSIDE_VALIDITY_WINDOW',
            pairingOutcome: 'INVALID_DECISION_WINDOW',
            entryIntentId: null,
          })
          // 3. Decision at exact expiry.
          expect(byReq.get('13'.padEnd(64, '0'))).toMatchObject({
            jevApprovalStatus: 'OUTSIDE_VALIDITY_WINDOW',
            pairingOutcome: 'INVALID_DECISION_WINDOW',
            entryIntentId: null,
          })
          // 4. Abandoned resolution.
          expect(byReq.get('14'.padEnd(64, '0'))).toMatchObject({
            jevApprovalStatus: 'INFERENCE_UNAVAILABLE',
            pairingOutcome: 'INFERENCE_UNAVAILABLE',
            entryIntentId: null,
          })
          // 5. Opposite-side intent.
          expect(byReq.get('15'.padEnd(64, '0'))).toMatchObject({
            pairingOutcome: 'APPROVED_NOT_PLANNED',
            entryIntentId: null,
          })
          // 6. Missing decision.
          expect(byReq.get('16'.padEnd(64, '0'))).toMatchObject({
            decisionPresent: false,
            jevApprovalStatus: 'MISSING_DECISION',
            pairingOutcome: 'MISSING_DECISION',
          })
          // 7. No-request v59 cycle retains identity.
          expect(byCycleNoReq.get(c7)).toMatchObject({
            protocolSchemaVersion: 'bayn.jev.protocol.v59',
            equityPolicyHash: v59EquityPolicyHash,
            v59PolicyProfile: 'RECONCILED_BASKET_VETO_ONLY',
            v59AdmissionMode: 'VETO_ONLY',
            jevApprovalStatus: 'MISSING_DECISION',
            pairingOutcome: 'MISSING_DECISION',
          })
          // 8. No-request v58 deterministic selection preserves entry fill only.
          expect(byCycleNoReq.get(c8)).toMatchObject({
            protocolSchemaVersion: 'bayn.jev.protocol.v58',
            symbol: 'AAPL',
            decisionSelected: true,
            jevApprovalStatus: 'DETERMINISTIC_NO_INFERENCE',
            pairingOutcome: 'DETERMINISTIC_FILLED',
            entryFillCount: 1,
            entryFilledQuantityAtoms: '50000000000',
            entryFillVwapPriceAtoms: '220000000000',
            firstFillAt: '2026-12-24T15:05:00.000Z',
            lastFillAt: '2026-12-24T15:05:00.000Z',
          })
          // Foreign account excluded.
          expect(exported.rows.some((r) => r.cycleId === 'ff'.padEnd(64, '0'))).toBe(false)

          // Privacy canary scan across rendered JSON and TSV.
          const json = renderJevReceiptObservabilityJson(exported)
          const tsv = renderJevReceiptObservabilityTsv(exported.rows)
          for (const canary of [
            accountId,
            foreignAccountId,
            'CANARY_CID_ENTRY_1',
            'CANARY_CID_PROTECTIVE_1',
            'CANARY_CID_ROGUE',
            'CANARY_CID_OPP_1',
            'CANARY_CID_V58_ENTRY',
            'CANARY_CID_V58_EXIT',
            'CANARY_BO_ENTRY_1',
            'CANARY_BO_EXIT_1',
            'CANARY_FILL_ENTRY_1',
            'CANARY_FILL_EXIT_1',
          ]) {
            expect(json).not.toContain(canary)
            expect(tsv).not.toContain(canary)
          }
        }),
      ).pipe(
        // @effect-diagnostics-next-line strictEffectProvide:off -- integration test owns PG layer
        Effect.provide(
          PostgresClientLive({
            operationTimeoutMs: 30_000,
            postgres: { url: Redacted.make(url.toString()), tls: false, caPath: '/unused' },
          }).pipe(Layer.provideMerge(NodeServices.layer)),
        ),
      ),
    )
  },
  30_000,
)

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { NodeServices } from '@effect/platform-node'
import { PgClient } from '@effect/sql-pg'
import { Effect, Layer, ManagedRuntime, Queue, Redacted, Result } from 'effect'

import jevDirectMetadataColumns from '../../migrations/0291_jev_direct_metadata_columns'
import { DecisionEvidenceMismatch } from '../cycle/store/model'
import { makeCycleQueries } from '../cycle/store/queries'
import { BrokerEnvironment } from '../broker/identity'
import { canonicalHashV1Result, sha256 } from '../hash'
import { makeInferenceExpenseQuote } from '../inference-expense'
import { backdatedInferenceExpenseRateCard } from '../inference-expense.test-support'
import { makeInferenceExpenseStore } from '../inference-expense-postgres'
import { JevCandidatePlanStatus, JevCandidateResultStatus } from '../jev/batch'
import { authenticateJevResponse, decodeJevResponse, jevModel } from '../jev/contract'
import { decideJevEntry } from '../jev/decision'
import {
  buildJevExitAdviceRequest,
  computeJevExitAdviceSnapshotId,
  JEV_EXIT_ADVICE_QUESTION_NAMES,
  makeJevExitAdviceEvaluationReceipt,
  makeJevExitAdviceEvaluationRequest,
  prepareJevExitAdviceQuote,
} from '../jev/exit-advice'
import { nativeJevCycleDraft, nativeJevFixture } from '../jev/native.test-support'
import { makeJevObservation, ownJevObservation } from '../jev/observation'
import { decodeJevPortfolio, JevPurpose } from '../jev/portfolio'
import { candidateJevProtocolV60OrderFlowDocument, decodeJevProtocol } from '../jev/protocol'
import { compileJevEntry } from '../jev/runtime'
import { reconciledStateHash } from '../reconciliation/broker-model'
import {
  buildAndDecodeExecutionDoc,
  buildBatchResultForFixture,
  makeScaleFixture,
  OBSERVED_TRIPLE_RISK_FLAGS,
} from '../jev/xenon-risk.test-support'
import type { IntradayBar, IntradayQuote } from '../market-data/intraday/model'
import { streamingSnapshotReference } from '../market-data/streaming/reference'
import type { StrategyMarketSnapshot } from '../market-data/streaming/snapshot'
import { strategyExecutionRiskPolicy } from '../execution/risk-policy'
import { isShortExitPlan } from '../strategy/funded-exit-plan'
import { makeJevStrategyRuntime } from '../strategy'
import { baynTestPostgresUrl } from '../test-environment.test-support'
import {
  migratePostgresSchemaWhere,
  resetAndMigratePostgresSchema,
  resetAndMigratePostgresSchemaWhere,
} from '../testing/postgres-schema.test-support'
import {
  prepareClonedPostgres,
  type PostgresTestDatabase,
  type PostgresTestTemplate,
} from '../testing/postgres-template.test-support'
import { config as fixtureConfig, provenance } from '../testing/runtime-fixtures'
import { utcInstantFromEpochMillis } from '../time'
import { PostgresClientLive } from './postgres-client'
import { postgresMigrations } from './postgres-migrations'

const describePostgres = baynTestPostgresUrl === undefined ? describe.skip : describe
const testUrl = baynTestPostgresUrl ?? 'postgresql://bayn@127.0.0.1:55442/bayn_direct_meta_test'

const BASE_TABLES = [
  'intraday_candidate_observations',
  'jev_evaluation_requests',
  'jev_inference_handoffs',
  'jev_evaluation_receipts',
  'jev_batch_plans',
  'jev_batch_results',
] as const

const makeRuntime = (url: string, maxConnections = 8) =>
  ManagedRuntime.make(
    PostgresClientLive(
      {
        ...fixtureConfig,
        operationTimeoutMs: 15_000,
        postgres: { url: Redacted.make(url), tls: false, caPath: '/unused' },
      },
      { maxConnections, applicationName: 'bayn-direct-meta-test' },
    ).pipe(Layer.provideMerge(NodeServices.layer)),
  )

const readSqlState = (err: unknown): string | undefined => {
  if (typeof err !== 'object' || err === null) return undefined
  const record = err as { readonly code?: unknown; readonly cause?: unknown; readonly reason?: unknown }
  if (typeof record.code === 'string') return record.code
  return readSqlState(record.reason) ?? readSqlState(record.cause)
}

const buildV60Bundle = async (minute = 120) => {
  const base = makeScaleFixture({ minute, shortAllowed: true, trending: true })
  const accountId = `replay-${sha256('wave-19c-direct-metadata')}`
  const brokerStateBase = {
    ...base.portfolio.brokerState,
    account: { ...base.portfolio.brokerState.account, accountId },
  }
  const stateHash = Result.getOrThrow(reconciledStateHash(brokerStateBase))
  const brokerState = {
    ...brokerStateBase,
    reconciliation: {
      ...brokerStateBase.reconciliation,
      accountId,
      expectedHash: stateHash,
      observedHash: stateHash,
    },
  }
  const portfolio = Result.getOrThrow(
    decodeJevPortfolio({
      purpose: JevPurpose.Entry,
      brokerState,
      concurrentDisjointPositions: true,
    }),
  )
  const draft = nativeJevCycleDraft(
    base.protocol,
    base.calendar,
    accountId,
    base.observation.payload.authorityGenerationHash,
  )
  const observation = Result.getOrThrow(
    makeJevObservation({
      cycleId: draft.identity.cycleId,
      authorityGenerationHash: base.observation.payload.authorityGenerationHash,
      protocol: base.protocol,
      portfolio,
      snapshot: base.snapshot,
      ...(base.observation.payload.xenonHistory === undefined
        ? {}
        : { xenonHistory: base.observation.payload.xenonHistory }),
      ...(base.observation.payload.equityShortEligibility === undefined
        ? {}
        : { equityShortEligibility: base.observation.payload.equityShortEligibility }),
    }),
  )
  const owned = Result.getOrThrow(ownJevObservation(observation.payload))
  const fixture = { ...base, portfolio, draft, observation, owned }
  const batch = await buildBatchResultForFixture(fixture, OBSERVED_TRIPLE_RISK_FLAGS)
  const target = Result.getOrThrow(decideJevEntry(batch.evidence, { featureFlags: OBSERVED_TRIPLE_RISK_FLAGS }))
  const pricing = fixture.makePricingSnapshot(target.selectedSymbols, target.decidedAt)
  const compiled = Result.getOrThrow(
    compileJevEntry(target, fixture.snapshot, pricing, { featureFlags: OBSERVED_TRIPLE_RISK_FLAGS }),
  )
  const doc = await buildAndDecodeExecutionDoc(fixture, compiled)
  return { fixture, batch, target, pricing, compiled, doc }
}

type V60Bundle = Awaited<ReturnType<typeof buildV60Bundle>>

const buildManageAdviceFixture = (
  cycleId: string,
  authorityGenerationHash: string,
  accountId: string,
  observedAt: string,
  expiresAt: string,
) => {
  const v60 = Result.getOrThrow(decodeJevProtocol(candidateJevProtocolV60OrderFlowDocument))
  const fillAt = utcInstantFromEpochMillis(Date.parse(observedAt) - 16 * 60_000)
  const native = nativeJevFixture(JevPurpose.Manage, fillAt, accountId, candidateJevProtocolV60OrderFlowDocument)
  if (native.portfolio.purpose !== JevPurpose.Manage) throw new Error('expected managed portfolio')
  const symbol = native.portfolio.entryFills[0]!.symbol
  const exitPlan = native.portfolio.exitPolicy.plans[symbol]!
  const entryPrice =
    Number(native.portfolio.brokerState.positions.find((p) => p.symbol === symbol)!.averageEntryPriceMicros) / 1_000_000
  const short = isShortExitPlan(exitPlan)
  const startMs = Date.parse(fillAt)
  const closes = Array.from({ length: 16 }, (_, i) =>
    short ? entryPrice * (1 + i * 0.0003) : entryPrice * (1 - i * 0.0003),
  )
  const bars: IntradayBar[] = closes.map((close, idx) => {
    const open = idx === 0 ? close : closes[idx - 1]!
    return {
      provider: 'alpaca',
      universeId: 'test',
      universeSymbolHash: '0'.repeat(64),
      feed: 'iex',
      marketSession: 'regular',
      delayClass: 'real_time_exchange_only',
      symbol,
      eventAt: utcInstantFromEpochMillis(startMs + idx * 60_000),
      ingestedAt: utcInstantFromEpochMillis(startMs + (idx + 1) * 60_000),
      sourceTopic: 'bars',
      sourcePartition: 0,
      sourceOffset: String(idx + 1),
      schemaVersion: 1,
      channel: 'bars',
      final: true,
      open,
      high: Math.max(open, close) + 0.01,
      low: Math.min(open, close) - 0.01,
      close,
      volume: 1000,
      vwap: close,
      tradeCount: '10',
    }
  })
  const lastClose = closes.at(-1)!
  const quote: IntradayQuote = {
    provider: 'alpaca',
    universeId: 'test',
    universeSymbolHash: '0'.repeat(64),
    feed: 'iex',
    marketSession: 'regular',
    delayClass: 'real_time_exchange_only',
    symbol,
    eventAt: observedAt,
    ingestedAt: observedAt,
    sourceTopic: 'quotes',
    sourcePartition: 0,
    sourceOffset: '1',
    schemaVersion: 1,
    bidPrice: lastClose - 0.01,
    askPrice: lastClose + 0.01,
    bidSize: 500,
    askSize: 500,
  }
  const checkpointMinuteEndAt = utcInstantFromEpochMillis(Date.parse(observedAt) - 10_000)
  const contextSnapshot = {
    bars,
    quotes: [quote],
    trades: [],
    latestQuotes: { [symbol]: quote },
    manifest: { rangeEndAt: checkpointMinuteEndAt, snapshotId: 'b'.repeat(64) },
  } as unknown as StrategyMarketSnapshot
  const facts = Result.getOrThrow(
    prepareJevExitAdviceQuote({
      portfolio: native.portfolio,
      exitPlan,
      protocol: v60,
      symbol,
      observedAt,
      exitAt: utcInstantFromEpochMillis(Date.parse(observedAt) + 4 * 3_600_000),
      quote,
    }),
  ).withMarketContext(contextSnapshot)
  const built = Result.getOrThrow(buildJevExitAdviceRequest(facts))
  const factsHash = Result.getOrThrow(canonicalHashV1Result(facts))
  const snapshotId = Result.getOrThrow(
    computeJevExitAdviceSnapshotId({
      cycleId,
      entryDecisionHash: native.portfolio.entryDecisionHash,
      symbol,
      checkpointMinuteEndAt,
      contextSnapshotId: contextSnapshot.manifest.snapshotId,
      factsHash,
    }),
  )
  const evalRequest = Result.getOrThrow(
    makeJevExitAdviceEvaluationRequest({
      cycleId,
      authorityGenerationHash,
      snapshotId,
      symbol,
      observedAt,
      expiresAt,
      requestHash: built.requestHash,
      request: built.request,
    }),
  )
  const q = JEV_EXIT_ADVICE_QUESTION_NAMES
  const partQuestion = built.request.questions[q.participationQuality]
  const legend =
    partQuestion?.type === 'score'
      ? Object.fromEntries(partQuestion.criteria.map((description, index) => [String(index), description]))
      : {}
  const rawResponse = {
    model: jevModel,
    answers: {
      [q.evidenceIdentifiable]: { type: 'noul', noul: 0.9 },
      [q.trajectoryRegime]: {
        type: 'choice',
        choice: 'adverse_reversal',
        confidence: 0.85,
        probabilities: {
          favorable_continuation: 0.05,
          orderly_pullback: 0.05,
          stalled_drift: 0.15,
          adverse_reversal: 0.75,
        },
      },
      [q.thesisIntact]: { type: 'noul', noul: 0.15 },
      [q.adverseReversalConfirmed]: { type: 'noul', noul: 0.85 },
      [q.continuationLikely]: { type: 'noul', noul: 0.15 },
      [q.participationQuality]: {
        type: 'score',
        score: 1,
        confidence: 0.9,
        probabilities: { '0': 0.2, '1': 0.6, '2': 0.2, '3': 0, '4': 0 },
        legend,
      },
      [q.winnerExhaustion]: { type: 'noul', noul: 0.2 },
    },
    usage: { input_tokens: 420, output_tokens: 32 },
  }
  const decoded = Result.getOrThrow(decodeJevResponse(built.request, rawResponse))
  const responseHash = Result.getOrThrow(canonicalHashV1Result(decoded))
  const completedAt = utcInstantFromEpochMillis(Date.parse(observedAt) + 200)
  const receipt = Result.getOrThrow(
    makeJevExitAdviceEvaluationReceipt(evalRequest, {
      startedAt: observedAt,
      completedAt,
      outcome: {
        status: 'RECEIVED',
        inference: {
          requestHash: evalRequest.requestHash,
          responseHash,
          startedAt: observedAt,
          completedAt,
          response: authenticateJevResponse(evalRequest.requestHash, responseHash, decoded),
        },
      },
    }),
  )
  return { evalRequest, receipt }
}

const seedAuthorityAndCycle = (sql: PgClient.PgClient, bundle: V60Bundle) =>
  Effect.gen(function* () {
    const { fixture, doc, pricing } = bundle
    const { draft, portfolio, protocol } = fixture
    const { brokerState } = portfolio
    const accountId = brokerState.account.accountId
    const generationHash = doc.bindings.authorityGenerationHash
    const parentGenerationHash = 'd'.repeat(64)
    const observedAt = fixture.observation.payload.observedAt
    const initialAt = utcInstantFromEpochMillis(Date.parse(observedAt) - 1000)
    const r = brokerState.reconciliation
    const strategy = makeJevStrategyRuntime(protocol, provenance)
    const policy = Result.getOrThrow(strategyExecutionRiskPolicy(accountId, strategy, BrokerEnvironment.Sandbox))
    const policyHash = yield* Effect.fromResult(canonicalHashV1Result(policy))
    const protocolParamHash = yield* Effect.fromResult(canonicalHashV1Result(protocol))

    const riskAuthority = doc.bindings.riskContext?.authority
    const authUpdatedAt = riskAuthority?.updatedAt ?? observedAt
    const authVersion = riskAuthority?.version ?? 1
    yield* sql`INSERT INTO authority_generations(generation_hash,schema_version,maximum,authority_version,activated_at)
      VALUES (${parentGenerationHash},'bayn.authority-generation-history.v1','OBSERVE',1,${initialAt})`
    yield* sql`INSERT INTO reconciliations(reconciliation_id,schema_version,account_id,expected_hash,observed_hash,content_hash,status,discrepancies,reconciled_at)
      VALUES (${r.reconciliationId},${r.schemaVersion},${accountId},${r.expectedHash},${r.observedHash},${r.contentHash},'EXACT','[]'::jsonb,${r.reconciledAt})`
    yield* sql`INSERT INTO authority_generations(generation_hash,schema_version,activation_schema_version,
      previous_generation_hash,maximum,authority_version,activation_source_revision,activation_image_repository,
      activation_image_digest,strategy_name,strategy_behavior_hash,strategy_parameter_hash,strategy_parameter_schema_version,
      strategy_protocol_hash,account_id,broker_identity_schema_version,broker_identity_hash,broker_provider,broker_environment,
      risk_policy_hash,proof_plan_hash,reconciliation_id,reconciliation_content_hash,research_plan_hash,activated_at)
      VALUES (${generationHash},'bayn.authority-generation-history.v1','bayn.paper-authority-generation.v3',${parentGenerationHash},
      'PAPER',2,${provenance.sourceRevision},${provenance.image.repository},${provenance.image.digest},
      'jev',${provenance.strategy.behaviorHash},${protocolParamHash},${protocol.schemaVersion},
      ${draft.identity.strategyProtocolHash},${accountId},'bayn.broker-identity.v2',${'9'.repeat(64)},'alpaca','sandbox',
      ${policyHash},${'8'.repeat(64)},${r.reconciliationId},${r.contentHash},${'7'.repeat(64)},${observedAt})`
    yield* sql`ALTER TABLE authority_state DISABLE TRIGGER USER`
    yield* sql`INSERT INTO authority_state(schema_version,generation_hash,maximum,effective,kill_state,reason,version,updated_at)
      VALUES ('bayn.paper-authority.v1',${generationHash},'PAPER','PAPER','CLEAR',NULL,${authVersion},${authUpdatedAt})`
    yield* sql`ALTER TABLE authority_state ENABLE TRIGGER USER`
    yield* sql`INSERT INTO valuations(valuation_id,schema_version,account_id,source_hash,cash_micros,
      long_market_value_micros,short_market_value_micros,equity_micros,as_of)
      VALUES (${'6'.repeat(64)},'bayn.paper-valuation.v1',${accountId},${'5'.repeat(64)},${brokerState.account.equityMicros},0,0,${brokerState.account.equityMicros},${observedAt})`
    yield* sql`INSERT INTO autonomous_cycles (
      cycle_id, schema_version, identity_schema_version, strategy_name,
      qualification_run_id, strategy_protocol_hash, account_id, entry_attempt_ordinal,
      execution_policy_schema_version, execution_policy_hash,
      strategy_execution_model_hash, submission_window_ms,
      warmup_after_open_ms, submission_cutoff_before_close_ms,
      window_schema_version, execution_calendar_schema_version,
      execution_calendar_source, execution_calendar_hash, execution_session_date,
      submission_open_at, execution_open_at, execution_close_at, submission_cutoff_at,
      state, state_version, created_at, updated_at
    ) VALUES (
      ${draft.identity.cycleId}, ${draft.schemaVersion}, ${draft.identity.schemaVersion}, ${draft.identity.strategyName},
      ${draft.identity.qualificationRunId}, ${draft.identity.strategyProtocolHash}, ${accountId},
      ${draft.identity.entryAttemptOrdinal},
      ${draft.identity.executionPolicy.schemaVersion}, ${draft.identity.executionPolicy.executionPolicyHash},
      ${draft.identity.executionPolicy.strategyExecutionModelHash},
      ${Date.parse(draft.window.submissionCutoffAt) - Date.parse(draft.window.submissionOpenAt)},
      ${draft.identity.executionPolicy.warmupAfterOpenMs},
      ${draft.identity.executionPolicy.submissionCutoffBeforeCloseMs},
      ${draft.window.schemaVersion}, ${draft.window.executionCalendarSchemaVersion},
      ${draft.window.executionCalendarSource}, ${draft.window.executionCalendarHash},
      ${draft.window.executionSessionDate},
      ${draft.window.submissionOpenAt}, ${draft.window.executionOpenAt},
      ${draft.window.executionCloseAt}, ${draft.window.submissionCutoffAt},
      'PENDING', 1, ${observedAt}, ${observedAt}
    )`
    yield* sql`UPDATE autonomous_cycles
      SET state = 'ACTIVE', state_version = 2, updated_at = ${observedAt}
      WHERE cycle_id = ${draft.identity.cycleId}`

    yield* sql`INSERT INTO simulated_execution_clocks (account_id, source_manifest_hash, observed_at)
      VALUES (${accountId}, ${'e'.repeat(64)}, ${doc.createdAt})
      ON CONFLICT (account_id) DO UPDATE SET observed_at = EXCLUDED.observed_at`

    for (const ref of [streamingSnapshotReference(fixture.snapshot), streamingSnapshotReference(pricing)]) {
      yield* sql`INSERT INTO streaming_snapshot_references (snapshot_id, schema_version, content_hash, observed_at, manifest)
        VALUES (${ref.manifest.snapshotId}, ${ref.schemaVersion}, ${ref.manifest.contentHash},
          ${ref.manifest.observedAt}::timestamptz, ${sql.json(ref.manifest)})
        ON CONFLICT (snapshot_id) DO NOTHING`
    }
  })

const insertAllSixV60Tables = (
  sql: PgClient.PgClient,
  bundle: V60Bundle,
  options?: { readonly includeWork?: boolean; readonly skipResolutions?: boolean; readonly skipResults?: boolean },
) =>
  Effect.gen(function* () {
    const { fixture, batch } = bundle
    const { plan, batchResult } = batch
    const obs = fixture.observation.payload

    yield* sql`INSERT INTO intraday_candidate_observations (content_hash, cycle_id, observed_at, payload)
      VALUES (${plan.observationHash}, ${plan.cycleId}, ${obs.observedAt}::timestamptz, ${sql.json(obs)})`

    yield* sql`INSERT INTO jev_batch_plans (batch_id, cycle_id, authority_generation_hash, observation_hash, payload)
      VALUES (${plan.batchId}, ${plan.cycleId}, ${plan.authorityGenerationHash}, ${plan.observationHash}, ${sql.json(plan)})`

    const requested = plan.candidates.flatMap((c) => (c.status === JevCandidatePlanStatus.Requested ? [c.request] : []))
    for (const req of requested) {
      yield* sql`INSERT INTO jev_evaluation_requests (request_id, cycle_id, authority_generation_hash, payload)
        VALUES (${req.requestId}, ${req.cycleId}, ${req.authorityGenerationHash}, ${sql.json(req)})`
    }

    if (options?.includeWork) {
      const dispatches = requested.map((r) => ({
        requestId: r.requestId,
        claimedAt: plan.observedAt,
        visualClaim: null,
      }))
      yield* sql`INSERT INTO jev_inference_work (batch_id, dispatches, admission_deadline_at)
        VALUES (${plan.batchId}, ${sql.json(dispatches)}, ${plan.expiresAt}::timestamptz)`
    }

    for (const candidate of batchResult.candidates) {
      if (candidate.status !== JevCandidateResultStatus.Resolved) continue
      const receipt = candidate.receipt
      if (receipt !== null && receipt.outcome.status === 'COMPLETED') {
        const handoff = receipt.outcome.completion.handoff
        yield* sql`INSERT INTO jev_inference_handoffs (request_id, handoff_hash, payload)
          VALUES (${candidate.requestId}, ${handoff.handoffHash}, ${sql.json(handoff)})`
      }
      if (receipt !== null) {
        yield* sql`INSERT INTO jev_evaluation_receipts (request_id, receipt_hash, payload)
          VALUES (${candidate.requestId}, ${receipt.receiptHash}, ${sql.json(receipt)})`
      }
      if (!options?.skipResolutions) {
        yield* sql`INSERT INTO jev_evaluation_resolutions (request_id, resolution_hash, payload)
          VALUES (${candidate.requestId}, ${candidate.resolution.resolutionHash}, ${sql.json(candidate.resolution)})`
      }
    }

    if (!options?.skipResults) {
      yield* sql`INSERT INTO jev_batch_results (batch_id, result_hash, payload)
        VALUES (${plan.batchId}, ${batchResult.resultHash}, ${sql.json(batchResult)})`
    }
  })

// Mirror toastReadsFor in jev-native-exit-recovery-postgres.integration.test.ts:
// force backend statistics publication before clearing the reader snapshot so every
// baseline and post-operation measurement reflects all I/O performed on this connection.
const readToastBlockTotals = (sql: PgClient.PgClient, tables: readonly string[]) =>
  Effect.gen(function* () {
    yield* sql`SELECT pg_stat_force_next_flush()`
    yield* sql`SELECT pg_stat_clear_snapshot()`
    const rows = yield* sql<{ readonly relname: string; readonly toast_blks: string }>`
      SELECT relname, (COALESCE(toast_blks_read, 0) + COALESCE(toast_blks_hit, 0))::text AS toast_blks
      FROM pg_statio_user_tables
      WHERE schemaname = 'public' AND relname = ANY(${tables}::text[])
      ORDER BY relname
    `
    return Object.fromEntries(rows.map((r) => [r.relname, Number(r.toast_blks)]))
  })

describePostgres('Wave 19C direct JEV base-table metadata columns and zero-TOAST proofs', () => {
  let template: PostgresTestTemplate
  let database: PostgresTestDatabase
  let runtime: ReturnType<typeof makeRuntime>
  let sharedBundle: V60Bundle

  beforeAll(async () => {
    sharedBundle = await buildV60Bundle(120)
    template = await prepareClonedPostgres(testUrl, async (url) => {
      const rt = makeRuntime(url)
      try {
        await rt.runPromise(postgresMigrations)
      } finally {
        await rt.dispose()
      }
    })
  }, 60_000)

  beforeEach(async () => {
    database = await template.clone()
    runtime = makeRuntime(database.url)
  }, 30_000)

  afterEach(async () => {
    await runtime?.dispose()
    await database?.dispose()
  })

  afterAll(async () => {
    await template?.dispose()
  })

  const recordDecision = (sql: PgClient.PgClient) =>
    Effect.gen(function* () {
      yield* seedAuthorityAndCycle(sql, sharedBundle)
      yield* insertAllSixV60Tables(sql, sharedBundle, { includeWork: true })
      const { doc } = sharedBundle
      yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* sql`INSERT INTO autonomous_cycle_shadow_decisions(cycle_id,schema_version,document,created_at)
            VALUES (${doc.bindings.cycleId},${doc.schemaVersion},${sql.json(doc)},${doc.createdAt})`
          yield* sql`UPDATE autonomous_cycles SET snapshot_id = ${doc.bindings.snapshotId},
              decision_hash = ${doc.contentHash}, state_version = state_version + 1, updated_at = ${doc.createdAt}
              WHERE cycle_id = ${doc.bindings.cycleId}`
        }),
      )
    })

  test('0295 preserves every original payload, row version and unknown provenance during startup', async () => {
    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        yield* resetAndMigratePostgresSchemaWhere((id) => id <= 290)
        yield* recordDecision(sql)
        const originals = Effect.forEach(
          BASE_TABLES,
          (table) => sql`SELECT xmin::text, payload::text FROM ${sql(table)} ORDER BY payload::text`,
        )
        const before = yield* originals
        for (const rows of before) expect(rows.length).toBeGreaterThan(0)
        const decision = sql`SELECT xmin::text, decision_hash, document::text FROM autonomous_cycle_shadow_decisions`
        const originalDecision = yield* decision
        yield* migratePostgresSchemaWhere((id) => id <= 295)
        expect(yield* originals).toEqual(before)
        expect(yield* decision).toEqual(originalDecision)
        for (const table of BASE_TABLES) {
          expect(
            yield* sql`SELECT bool_and(inserted_xid IS NULL AND payload_sha256 IS NULL) AS unknown FROM ${sql(table)}`,
          ).toEqual([{ unknown: true }])
        }
        expect(
          yield* sql`SELECT observation_hash, batch_id, document #>> '{strategyDecision,evidence,batchPlan,batchId}' AS batch,
              cycle_decision_document(document)::text = ${sql.json(sharedBundle.doc)}::jsonb::text AS exact
            FROM autonomous_cycle_shadow_decisions`,
        ).toEqual([{ observation_hash: null, batch_id: null, batch: sharedBundle.batch.plan.batchId, exact: true }])
      }),
    )
  }, 60_000)

  test('0295 upgrade through latest migrations rejects synthetic PAPER at 0299 and preserves payloads under clear OBSERVE', async () => {
    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        yield* resetAndMigratePostgresSchemaWhere((id) => id <= 290)
        yield* recordDecision(sql)
        const originals = Effect.forEach(
          BASE_TABLES,
          (table) => sql`SELECT xmin::text, payload::text FROM ${sql(table)} ORDER BY payload::text`,
        )
        const before = yield* originals
        const decision = sql`SELECT xmin::text, decision_hash, document::text FROM autonomous_cycle_shadow_decisions`
        const originalDecision = yield* decision

        yield* migratePostgresSchemaWhere((id) => id <= 296)
        const rejected = yield* Effect.result(postgresMigrations)
        expect(Result.isFailure(rejected)).toBe(true)
        if (Result.isFailure(rejected)) {
          expect(readSqlState(rejected.failure)).toBe('55000')
        }

        const observeGenerationHash = 'c'.repeat(64)
        const previousGenerationHash = sharedBundle.doc.bindings.authorityGenerationHash
        const [nextVersionRow] = yield* sql<{ readonly next_version: string }>`
          SELECT (greatest(
            COALESCE((SELECT max(authority_version) FROM authority_generations), 0),
            COALESCE((SELECT version FROM authority_state WHERE singleton), 0)
          ) + 1)::text AS next_version
        `
        const nextVersion = Number(nextVersionRow!.next_version)
        const observeAt = utcInstantFromEpochMillis(Date.parse(sharedBundle.doc.createdAt) + 1_000)
        yield* sql`INSERT INTO authority_generations(generation_hash,schema_version,previous_generation_hash,maximum,authority_version,activated_at)
          VALUES (${observeGenerationHash},'bayn.authority-generation-history.v1',${previousGenerationHash},'OBSERVE',${nextVersion},${observeAt}::timestamptz)`
        yield* sql`ALTER TABLE authority_state DISABLE TRIGGER USER`
        yield* sql`UPDATE authority_state
          SET generation_hash = ${observeGenerationHash},
              maximum = 'OBSERVE',
              effective = 'OBSERVE',
              kill_state = 'CLEAR',
              reason = NULL,
              version = ${nextVersion},
              updated_at = ${observeAt}::timestamptz
          WHERE singleton`
        yield* sql`ALTER TABLE authority_state ENABLE TRIGGER USER`

        yield* migratePostgresSchemaWhere((id) => id <= 299)
        expect(yield* sql`SELECT migration_id, name FROM schema_migrations WHERE migration_id = 299`).toEqual([
          { migration_id: 299, name: 'v60_protocol_observe_settlement' },
        ])
        expect(yield* originals).toEqual(before)
        expect(yield* decision).toEqual(originalDecision)
        for (const table of BASE_TABLES) {
          expect(
            yield* sql`SELECT bool_and(inserted_xid IS NULL AND payload_sha256 IS NULL) AS unknown FROM ${sql(table)}`,
          ).toEqual([{ unknown: true }])
        }
        expect(
          yield* sql`SELECT cycle_decision_document(document)::text = ${sql.json(sharedBundle.doc)}::jsonb::text AS exact
            FROM autonomous_cycle_shadow_decisions`,
        ).toEqual([{ exact: true }])
        const { doc, batch } = sharedBundle
        const [checked] = yield* sql`WITH original AS (SELECT ${sql.json(doc)}::jsonb AS body)
          SELECT decision_batch_matches(body) AS valid,
            decision_batch_matches(jsonb_set(body,'{createdAt}',to_jsonb(${batch.plan.expiresAt}::text))) AS expired,
            decision_batch_matches(jsonb_set(body,'{bindings,accountId}','"other"')) AS wrong_account,
            decision_batch_matches(jsonb_set(body,'{bindings,authorityGenerationHash}','"other"')) AS wrong_generation
          FROM original`
        expect(checked).toEqual({ valid: true, expired: false, wrong_account: false, wrong_generation: false })
      }),
    )
  }, 60_000)

  test('0295 seals original evidence, stores references and limits exact replay to authorized readers', async () => {
    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        const { doc } = sharedBundle
        yield* recordDecision(sql)
        for (const table of BASE_TABLES) {
          const body =
            table === 'intraday_candidate_observations' ? sql`candidate_observation_payload(payload)` : sql`payload`
          expect(
            yield* sql`SELECT bool_and(inserted_xid IS NOT NULL AND
              payload_sha256 IS NOT DISTINCT FROM sha256(convert_to(${body}::text, 'UTF8'))) AS sealed
            FROM ${sql(table)}`,
          ).toEqual([{ sealed: true }])
        }
        expect(
          yield* sql`SELECT cycle_decision_document(d.document)::text = ${sql.json(doc)}::jsonb::text AS exact,
            d.observation_hash, d.batch_id,
            (d.document #> '{strategyDecision,evidence}') ?| ARRAY['observation','batchPlan','batchResult'] AS duplicate,
            octet_length(d.document::text) < octet_length(cycle_decision_document(d.document)::text) AS smaller_decision,
            octet_length(o.payload::text) < octet_length(candidate_observation_payload(o.payload)::text) AS smaller_observation
            FROM autonomous_cycle_shadow_decisions d JOIN intraday_candidate_observations o ON o.content_hash=d.observation_hash`,
        ).toEqual([
          {
            exact: true,
            duplicate: false,
            smaller_decision: true,
            smaller_observation: true,
            observation_hash: sharedBundle.batch.plan.observationHash,
            batch_id: sharedBundle.batch.plan.batchId,
          },
        ])
        yield* sql.withTransaction(
          Effect.gen(function* () {
            yield* sql`SAVEPOINT evidence_role`
            yield* sql`CREATE ROLE bayn_evidence_reader_test LOGIN NOINHERIT`
            yield* sql`GRANT USAGE ON SCHEMA public TO bayn_evidence_reader_test`
            yield* sql`GRANT EXECUTE ON FUNCTION public.audit_cycle_decision_document(text,text),
              public.audit_candidate_observation_payload(text,text) TO bayn_evidence_reader_test`
            yield* sql`SET LOCAL ROLE bayn_evidence_reader_test`
            const readDecision = sql`SELECT public.audit_cycle_decision_document(${doc.bindings.cycleId}, ${doc.contentHash})::text =
            ${sql.json(doc)}::jsonb::text AS exact`
            const readObservation = sql`SELECT public.audit_candidate_observation_payload(${doc.bindings.cycleId}, ${sharedBundle.batch.plan.observationHash})::text =
            ${sql.json(sharedBundle.fixture.observation.payload)}::jsonb::text AS exact`
            for (const query of [readDecision, readObservation]) {
              expect(Result.isFailure(yield* Effect.result(sql.withTransaction(query)))).toBe(true)
            }
            yield* sql`RESET ROLE`
            // Match the original audit grants without exposing the source tables.
            yield* sql`GRANT SELECT ON public.autonomous_cycle_shadow_decisions, public.intraday_candidate_observations TO bayn_evidence_reader_test`
            yield* sql`SET LOCAL ROLE bayn_evidence_reader_test`
            expect(yield* readDecision).toEqual([{ exact: true }])
            expect(yield* readObservation).toEqual([{ exact: true }])
            expect(
              yield* sql`SELECT bool_or(has_table_privilege(rel, 'SELECT')) AS direct FROM unnest(ARRAY[
            'public.jev_batch_plans','public.jev_batch_results','public.streaming_snapshot_references',
            'public.simulated_snapshot_references']) AS sources(rel)`,
            ).toEqual([{ direct: false }])
            const invalid = sql`SELECT public.audit_cycle_decision_document(${doc.bindings.cycleId},${'f'.repeat(64)})`
            const crossCycle = sql`SELECT public.audit_candidate_observation_payload(${'f'.repeat(64)},${sharedBundle.batch.plan.observationHash})`
            const direct = sql`SELECT public.cycle_decision_document(document) FROM public.autonomous_cycle_shadow_decisions`
            for (const query of [invalid, crossCycle, direct]) {
              expect(Result.isFailure(yield* Effect.result(sql.withTransaction(query)))).toBe(true)
            }
            yield* sql`ROLLBACK TO SAVEPOINT evidence_role`
          }),
        )
        const rejected = yield* Effect.result(sql`UPDATE intraday_candidate_observations SET payload = '{}'`)
        expect(Result.isFailure(rejected)).toBe(true)
      }),
    )
  }, 60_000)

  test('0295 rejects expired, cross-account or wrong-generation batches and preserves grandfathered metadata', async () => {
    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        yield* resetAndMigratePostgresSchemaWhere((id) => id <= 290)
        yield* seedAuthorityAndCycle(sql, sharedBundle)
        yield* insertAllSixV60Tables(sql, sharedBundle)
        yield* sql`ALTER TABLE jev_batch_plans ADD CONSTRAINT newer_schema CHECK(payload->>'schemaVersion' = 'future') NOT VALID`
        yield* migratePostgresSchemaWhere((id) => id <= 295)
        const { doc, batch } = sharedBundle
        const [checked] = yield* sql`WITH original AS (SELECT ${sql.json(doc)}::jsonb AS body)
        SELECT decision_batch_matches(body) AS valid,
          decision_batch_matches(jsonb_set(body,'{createdAt}',to_jsonb(${batch.plan.expiresAt}::text))) AS expired,
          decision_batch_matches(jsonb_set(body,'{bindings,accountId}','"other"')) AS wrong_account,
          decision_batch_matches(jsonb_set(body,'{bindings,authorityGenerationHash}','"other"')) AS wrong_generation
        FROM original`
        expect(checked).toEqual({ valid: true, expired: false, wrong_account: false, wrong_generation: false })
        expect(yield* sql`SELECT payload_sha256, inserted_xid FROM jev_batch_plans`).toEqual([
          { payload_sha256: null, inserted_xid: null },
        ])
      }),
    )
  }, 60_000)

  test('migration 0291 adds direct nullable columns with zero sidecar tables, zero relfilenode rewrite, and populates all 6 tables via BEFORE INSERT', async () => {
    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        // Re-create from scratch up to 0290, capture table list & relfilenodes, then apply 0291.
        yield* resetAndMigratePostgresSchemaWhere((id) => id <= 290)
        const tablesBefore = yield* sql<{ readonly tablename: string }>`
          SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename
        `
        const filenodesBefore = yield* sql<{ readonly relname: string; readonly relfilenode: string }>`
          SELECT c.relname, c.relfilenode::text AS relfilenode
          FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = 'public' AND c.relname IN ${sql.in(BASE_TABLES)}
          ORDER BY c.relname
        `

        yield* sql.withTransaction(jevDirectMetadataColumns)
        // Re-running 0291 must be 100% idempotent.
        yield* sql.withTransaction(jevDirectMetadataColumns)

        const tablesAfter = yield* sql<{ readonly tablename: string }>`
          SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename
        `
        const filenodesAfter = yield* sql<{ readonly relname: string; readonly relfilenode: string }>`
          SELECT c.relname, c.relfilenode::text AS relfilenode
          FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = 'public' AND c.relname IN ${sql.in(BASE_TABLES)}
          ORDER BY c.relname
        `
        // Zero new tables (especially zero *_metadata sidecars) and zero relfilenode rewrites.
        expect(tablesAfter).toEqual(tablesBefore)
        expect(filenodesAfter).toEqual(filenodesBefore)

        // Seed and insert across all 6 tables; verify every direct column + tamper-guard identity.
        yield* seedAuthorityAndCycle(sql, sharedBundle)
        yield* insertAllSixV60Tables(sql, sharedBundle, { includeWork: true })

        const obs = sharedBundle.fixture.observation.payload
        const plan = sharedBundle.batch.plan
        const batchResult = sharedBundle.batch.batchResult

        const [obsRow] = yield* sql<{
          readonly xid_matches: boolean
          readonly sha_matches: boolean
          readonly schema_version: string | null
          readonly authority_generation_hash: string | null
          readonly portfolio_purpose: string | null
          readonly account_id: string | null
          readonly manifest_observed_at: string | null
          readonly manifest_snapshot_id: string | null
          readonly manifest_range_end_at: string | null
        }>`
          SELECT
            (inserted_xid IS NOT NULL AND xmin <> '2'::xid AND xmin = inserted_xid::xid) AS xid_matches,
            (payload_sha256 = pg_catalog.sha256(pg_catalog.convert_to(payload::text, 'UTF8'))) AS sha_matches,
            schema_version, authority_generation_hash, portfolio_purpose, account_id,
            manifest_observed_at, manifest_snapshot_id, manifest_range_end_at
          FROM intraday_candidate_observations WHERE content_hash = ${plan.observationHash}
        `
        expect(obsRow).toEqual({
          xid_matches: true,
          sha_matches: true,
          schema_version: obs.schemaVersion,
          authority_generation_hash: obs.authorityGenerationHash,
          portfolio_purpose: obs.portfolio.purpose,
          account_id: obs.portfolio.brokerState.account.accountId,
          manifest_observed_at: obs.manifest.observedAt,
          manifest_snapshot_id: obs.manifest.snapshotId,
          manifest_range_end_at: obs.manifest.rangeEndAt,
        })

        const [planRow] = yield* sql<{
          readonly xid_matches: boolean
          readonly sha_matches: boolean
          readonly schema_version: string | null
          readonly observed_matches: boolean
          readonly expires_matches: boolean
        }>`
          SELECT
            (inserted_xid IS NOT NULL AND xmin <> '2'::xid AND xmin = inserted_xid::xid) AS xid_matches,
            (payload_sha256 = pg_catalog.sha256(pg_catalog.convert_to(payload::text, 'UTF8'))) AS sha_matches,
            schema_version,
            (observed_at = ${plan.observedAt}::timestamptz) AS observed_matches,
            (expires_at = ${plan.expiresAt}::timestamptz) AS expires_matches
          FROM jev_batch_plans WHERE batch_id = ${plan.batchId}
        `
        expect(planRow).toEqual({
          xid_matches: true,
          sha_matches: true,
          schema_version: plan.schemaVersion,
          observed_matches: true,
          expires_matches: true,
        })

        const [resultRow] = yield* sql<{
          readonly xid_matches: boolean
          readonly sha_matches: boolean
          readonly schema_version: string | null
          readonly completed_matches: boolean
        }>`
          SELECT
            (inserted_xid IS NOT NULL AND xmin <> '2'::xid AND xmin = inserted_xid::xid) AS xid_matches,
            (payload_sha256 = pg_catalog.sha256(pg_catalog.convert_to(payload::text, 'UTF8'))) AS sha_matches,
            schema_version,
            (completed_at = ${batchResult.completedAt}::timestamptz) AS completed_matches
          FROM jev_batch_results WHERE batch_id = ${plan.batchId}
        `
        expect(resultRow).toEqual({
          xid_matches: true,
          sha_matches: true,
          schema_version: batchResult.schemaVersion,
          completed_matches: true,
        })

        const firstResolved = batchResult.candidates.find((c) => c.status === JevCandidateResultStatus.Resolved)
        if (firstResolved === undefined || firstResolved.status !== JevCandidateResultStatus.Resolved)
          throw new Error('Expected at least one resolved candidate')

        const [reqRow] = yield* sql<{
          readonly xid_matches: boolean
          readonly sha_matches: boolean
          readonly protocol_schema_version: string | null
          readonly request_schema_version: string | null
          readonly decision_purpose: string | null
          readonly request_model: string | null
          readonly observed_non_null: boolean
          readonly expires_non_null: boolean
        }>`
          SELECT
            (inserted_xid IS NOT NULL AND xmin <> '2'::xid AND xmin = inserted_xid::xid) AS xid_matches,
            (payload_sha256 = pg_catalog.sha256(pg_catalog.convert_to(payload::text, 'UTF8'))) AS sha_matches,
            protocol_schema_version, request_schema_version, decision_purpose, request_model,
            (observed_at IS NOT NULL) AS observed_non_null,
            (expires_at IS NOT NULL) AS expires_non_null
          FROM jev_evaluation_requests WHERE request_id = ${firstResolved.requestId}
        `
        expect(reqRow).toEqual({
          xid_matches: true,
          sha_matches: true,
          protocol_schema_version: 'bayn.jev.protocol.v60',
          request_schema_version: 'bayn.entry-inference-input.v8',
          decision_purpose: null,
          request_model: null,
          observed_non_null: true,
          expires_non_null: true,
        })

        const [handoffRow] = yield* sql<{
          readonly xid_matches: boolean
          readonly sha_matches: boolean
          readonly schema_version: string | null
          readonly disposition_status: string | null
        }>`
          SELECT
            (inserted_xid IS NOT NULL AND xmin <> '2'::xid AND xmin = inserted_xid::xid) AS xid_matches,
            (payload_sha256 = pg_catalog.sha256(pg_catalog.convert_to(payload::text, 'UTF8'))) AS sha_matches,
            schema_version, disposition_status
          FROM jev_inference_handoffs WHERE request_id = ${firstResolved.requestId}
        `
        expect(handoffRow).toEqual({
          xid_matches: true,
          sha_matches: true,
          schema_version: 'bayn.entry-handoff.v6',
          disposition_status: 'READY',
        })

        const [receiptRow] = yield* sql<{
          readonly xid_matches: boolean
          readonly sha_matches: boolean
          readonly schema_version: string | null
          readonly outcome_status: string | null
          readonly outcome_failure: string | null
        }>`
          SELECT
            (inserted_xid IS NOT NULL AND xmin <> '2'::xid AND xmin = inserted_xid::xid) AS xid_matches,
            (payload_sha256 = pg_catalog.sha256(pg_catalog.convert_to(payload::text, 'UTF8'))) AS sha_matches,
            schema_version, outcome_status, outcome_failure
          FROM jev_evaluation_receipts WHERE request_id = ${firstResolved.requestId}
        `
        expect(receiptRow).toEqual({
          xid_matches: true,
          sha_matches: true,
          schema_version: 'bayn.jev-evaluation-receipt.v3',
          outcome_status: 'COMPLETED',
          outcome_failure: null,
        })

        // Verify v1 MANAGE exit advice request populates decision_purpose & request_model.
        const { evalRequest: adviceEvalReq } = buildManageAdviceFixture(
          plan.cycleId,
          plan.authorityGenerationHash,
          obs.portfolio.brokerState.account.accountId,
          obs.observedAt,
          plan.expiresAt,
        )
        // Schema at 0291 predates 0297, so test the retained v1 MANAGE exit advice shape here.
        const retainedV1AdviceEvalReq = {
          ...adviceEvalReq,
          request: {
            ...adviceEvalReq.request,
            state: {
              ...(adviceEvalReq.request.state as Record<string, unknown>),
              schemaVersion: 'bayn.jev-exit-advice-state.v1',
            },
          },
        }
        // Attempt to forge payload_sha256 & inserted_xid on INSERT -> trigger overwrites both.
        yield* sql`INSERT INTO jev_evaluation_requests
          (request_id, cycle_id, authority_generation_hash, payload, inserted_xid, payload_sha256)
          VALUES (${retainedV1AdviceEvalReq.requestId}, ${retainedV1AdviceEvalReq.cycleId}, ${retainedV1AdviceEvalReq.authorityGenerationHash},
            ${sql.json(retainedV1AdviceEvalReq)}, '1'::xid8, decode(${'00'.repeat(32)}, 'hex'))`
        const [adviceRow] = yield* sql<{
          readonly xid_matches: boolean
          readonly sha_matches: boolean
          readonly decision_purpose: string | null
          readonly request_model: string | null
        }>`
          SELECT
            (inserted_xid IS NOT NULL AND xmin <> '2'::xid AND xmin = inserted_xid::xid) AS xid_matches,
            (payload_sha256 = pg_catalog.sha256(pg_catalog.convert_to(payload::text, 'UTF8'))) AS sha_matches,
            decision_purpose, request_model
          FROM jev_evaluation_requests WHERE request_id = ${adviceEvalReq.requestId}
        `
        expect(adviceRow).toEqual({
          xid_matches: true,
          sha_matches: true,
          decision_purpose: 'MANAGE',
          request_model: jevModel,
        })
      }),
    )
  }, 60_000)

  test('tampering via DISABLE TRIGGER USER + UPDATE advances xmin and fails closed across all 4 guards/paths', async () => {
    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        yield* seedAuthorityAndCycle(sql, sharedBundle)

        const { fixture, batch, doc } = sharedBundle
        const { plan, batchResult } = batch
        const obs = fixture.observation.payload
        const firstResolved = batchResult.candidates.find((c) => c.status === JevCandidateResultStatus.Resolved)
        if (firstResolved === undefined || firstResolved.status !== JevCandidateResultStatus.Resolved)
          throw new Error('Expected resolved candidate')
        const firstReceipt = firstResolved.receipt
        if (firstReceipt === null || firstReceipt.outcome.status !== 'COMPLETED')
          throw new Error('Expected completed receipt')
        const firstHandoff = firstReceipt.outcome.completion.handoff

        // 1. guard_jev_inference_work tamper test:
        // Insert observation + plan, tamper observation.payload, then insert jev_inference_work.
        // guard_jev_inference_work must detect xmin <> inserted_xid::xid and hash the tampered payload.
        yield* sql`INSERT INTO intraday_candidate_observations (content_hash, cycle_id, observed_at, payload)
          VALUES (${plan.observationHash}, ${plan.cycleId}, ${obs.observedAt}::timestamptz, ${sql.json(obs)})`
        yield* sql`INSERT INTO jev_batch_plans (batch_id, cycle_id, authority_generation_hash, observation_hash, payload)
          VALUES (${plan.batchId}, ${plan.cycleId}, ${plan.authorityGenerationHash}, ${plan.observationHash}, ${sql.json(plan)})`
        yield* sql`ALTER TABLE intraday_candidate_observations DISABLE TRIGGER USER`
        yield* sql`UPDATE intraday_candidate_observations
          SET payload = payload || '{"tamperedObs":true}'::jsonb
          WHERE content_hash = ${plan.observationHash}`
        yield* sql`ALTER TABLE intraday_candidate_observations ENABLE TRIGGER USER`
        const [workRow] = yield* sql<{
          readonly work_matches_live: boolean
          readonly work_matches_stale: boolean
          readonly xid_tripped: boolean
        }>`
          WITH inserted AS (
            INSERT INTO jev_inference_work (batch_id, dispatches, admission_deadline_at)
            VALUES (${plan.batchId}, '[{}]'::jsonb, ${plan.expiresAt}::timestamptz)
            RETURNING source_sha256
          )
          SELECT
            (inserted.source_sha256 = pg_catalog.sha256(pg_catalog.convert_to(candidate_observation_payload(o.payload)::text, 'UTF8'))) AS work_matches_live,
            (inserted.source_sha256 = o.payload_sha256) AS work_matches_stale,
            (o.xmin <> o.inserted_xid::xid) AS xid_tripped
          FROM inserted
          JOIN intraday_candidate_observations o ON o.content_hash = ${plan.observationHash}
        `
        expect(workRow).toEqual({ work_matches_live: true, work_matches_stale: false, xid_tripped: true })

        // Reset clean DB for enforce_entry_inference_receipt tamper test.
        yield* resetAndMigratePostgresSchema
        yield* seedAuthorityAndCycle(sql, sharedBundle)
        yield* sql`INSERT INTO intraday_candidate_observations (content_hash, cycle_id, observed_at, payload)
          VALUES (${plan.observationHash}, ${plan.cycleId}, ${obs.observedAt}::timestamptz, ${sql.json(obs)})`
        yield* sql`INSERT INTO jev_batch_plans (batch_id, cycle_id, authority_generation_hash, observation_hash, payload)
          VALUES (${plan.batchId}, ${plan.cycleId}, ${plan.authorityGenerationHash}, ${plan.observationHash}, ${sql.json(plan)})`
        const requested = plan.candidates.flatMap((c) =>
          c.status === JevCandidatePlanStatus.Requested ? [c.request] : [],
        )
        for (const req of requested) {
          yield* sql`INSERT INTO jev_evaluation_requests (request_id, cycle_id, authority_generation_hash, payload)
            VALUES (${req.requestId}, ${req.cycleId}, ${req.authorityGenerationHash}, ${sql.json(req)})`
        }
        yield* sql`INSERT INTO jev_inference_handoffs (request_id, handoff_hash, payload)
          VALUES (${firstResolved.requestId}, ${firstHandoff.handoffHash}, ${sql.json(firstHandoff)})`

        // 2. enforce_entry_inference_receipt tamper test (handoff tampered after insert -> 23514 fail closed).
        yield* sql`ALTER TABLE jev_inference_handoffs DISABLE TRIGGER USER`
        yield* sql`UPDATE jev_inference_handoffs
          SET payload = payload || '{"tamperedHandoff":true}'::jsonb
          WHERE request_id = ${firstResolved.requestId}`
        yield* sql`ALTER TABLE jev_inference_handoffs ENABLE TRIGGER USER`

        const tamperedReceiptErr = yield* sql`
          INSERT INTO jev_evaluation_receipts (request_id, receipt_hash, payload)
          VALUES (${firstResolved.requestId}, ${firstReceipt.receiptHash}, ${sql.json(firstReceipt)})
        `.pipe(Effect.flip)
        expect(readSqlState(tamperedReceiptErr)).toBe('23514')

        // 2b. enforce_entry_inference_receipt tamper test on v1 MANAGE request (decisionPurpose tampered -> 23514).
        const { evalRequest: adviceEvalReq, receipt: adviceReceipt } = buildManageAdviceFixture(
          plan.cycleId,
          plan.authorityGenerationHash,
          obs.portfolio.brokerState.account.accountId,
          obs.observedAt,
          plan.expiresAt,
        )
        yield* sql`INSERT INTO jev_evaluation_requests (request_id, cycle_id, authority_generation_hash, payload)
          VALUES (${adviceEvalReq.requestId}, ${adviceEvalReq.cycleId}, ${adviceEvalReq.authorityGenerationHash}, ${sql.json(adviceEvalReq)})`
        yield* sql`ALTER TABLE jev_evaluation_requests DROP CONSTRAINT jev_evaluation_requests_check`
        yield* sql`ALTER TABLE jev_evaluation_requests DISABLE TRIGGER USER`
        yield* sql`UPDATE jev_evaluation_requests
          SET payload = jsonb_set(payload, '{request,state,task,decisionPurpose}', '"ENTRY"'::jsonb)
          WHERE request_id = ${adviceEvalReq.requestId}`
        yield* sql`ALTER TABLE jev_evaluation_requests ENABLE TRIGGER USER`
        const tamperedManageErr = yield* sql`
          INSERT INTO jev_evaluation_receipts (request_id, receipt_hash, payload)
          VALUES (${adviceEvalReq.requestId}, ${adviceReceipt.receiptHash}, ${sql.json(adviceReceipt)})
        `.pipe(Effect.flip)
        expect(readSqlState(tamperedManageErr)).toBe('23514')

        // 3. persistDecisionWithEvidence + decisionEvidenceMismatch tamper tests on all 3 tables
        //    (including observation tamper when jev_inference_work holds pre-tamper source_sha256!).
        for (const tableToTamper of [
          'jev_batch_plans',
          'jev_batch_results',
          'intraday_candidate_observations',
        ] as const) {
          yield* resetAndMigratePostgresSchema
          yield* seedAuthorityAndCycle(sql, sharedBundle)
          yield* insertAllSixV60Tables(sql, sharedBundle, { includeWork: true })
          const queries = makeCycleQueries(sql)
          const persistDecisionWithEvidence = queries.persistDecisionWithEvidence
          expect(yield* queries.decisionEvidenceMismatch(doc)).toBeNull()

          yield* sql.unsafe(`ALTER TABLE ${tableToTamper} DISABLE TRIGGER USER`)
          if (tableToTamper === 'intraday_candidate_observations') {
            yield* sql`UPDATE intraday_candidate_observations
              SET payload = payload || '{"tamperedBinding":true}'::jsonb
              WHERE content_hash = ${plan.observationHash}`
          } else if (tableToTamper === 'jev_batch_plans') {
            yield* sql`UPDATE jev_batch_plans
              SET payload = payload || '{"tamperedBinding":true}'::jsonb
              WHERE batch_id = ${plan.batchId}`
          } else {
            yield* sql`UPDATE jev_batch_results
              SET payload = payload || '{"tamperedBinding":true}'::jsonb
              WHERE batch_id = ${plan.batchId}`
          }
          yield* sql.unsafe(`ALTER TABLE ${tableToTamper} ENABLE TRIGGER USER`)

          expect(yield* queries.decisionEvidenceMismatch(doc)).toBe(DecisionEvidenceMismatch.Jev)
          const persisted = yield* persistDecisionWithEvidence(doc.bindings.cycleId, doc)
          expect(persisted.mismatch).toBe(DecisionEvidenceMismatch.Jev)
          expect(persisted.decisionHash).toBeNull()
        }

        // 4. inference_expense_source_needs_quotes tamper test:
        //    Freeze 1 JEV quote for resolved v60 request -> needs_quotes = false.
        //    Tamper request protocol to v58 (2 quotes required) -> xmin trips -> needs_quotes = true!
        yield* resetAndMigratePostgresSchema
        yield* seedAuthorityAndCycle(sql, sharedBundle)
        yield* insertAllSixV60Tables(sql, sharedBundle)

        const accountId = sharedBundle.fixture.portfolio.brokerState.account.accountId
        const expenseStore = makeInferenceExpenseStore(sql, accountId, sharedBundle.fixture.sessionDate)
        const sources = yield* expenseStore.newSources
        const targetSource = sources.find((s) => s.requestId === firstResolved.requestId)
        expect(targetSource).toBeDefined()
        const quote = Result.getOrThrow(makeInferenceExpenseQuote(targetSource!, backdatedInferenceExpenseRateCard))
        yield* expenseStore.freeze([quote])

        const [beforeTamper] = yield* sql<{ readonly needs: boolean }>`
          SELECT inference_expense_source_needs_quotes(${firstResolved.requestId}) AS needs
        `
        expect(beforeTamper?.needs).toBe(false)

        yield* sql`ALTER TABLE jev_evaluation_requests DROP CONSTRAINT jev_evaluation_requests_check`
        yield* sql`ALTER TABLE jev_evaluation_requests DISABLE TRIGGER USER`
        yield* sql`UPDATE jev_evaluation_requests
          SET payload = jsonb_set(payload, '{request,protocol,schemaVersion}', '"bayn.jev.protocol.v58"'::jsonb)
          WHERE request_id = ${firstResolved.requestId}`
        yield* sql`ALTER TABLE jev_evaluation_requests ENABLE TRIGGER USER`

        const [afterReqTamper] = yield* sql<{ readonly needs: boolean }>`
          SELECT inference_expense_source_needs_quotes(${firstResolved.requestId}) AS needs
        `
        expect(afterReqTamper?.needs).toBe(true)

        // Restore v60 request in a fresh DB and tamper handoff disposition_status -> needs_quotes flips to true.
        yield* resetAndMigratePostgresSchema
        yield* seedAuthorityAndCycle(sql, sharedBundle)
        yield* insertAllSixV60Tables(sql, sharedBundle)
        const freshSources = yield* makeInferenceExpenseStore(sql, accountId, sharedBundle.fixture.sessionDate)
          .newSources
        const freshTarget = freshSources.find((s) => s.requestId === firstResolved.requestId)!
        const freshQuote = Result.getOrThrow(makeInferenceExpenseQuote(freshTarget, backdatedInferenceExpenseRateCard))
        yield* makeInferenceExpenseStore(sql, accountId, sharedBundle.fixture.sessionDate).freeze([freshQuote])
        expect(
          (yield* sql<{ readonly needs: boolean }>`
              SELECT inference_expense_source_needs_quotes(${firstResolved.requestId}) AS needs
            `)[0]?.needs,
        ).toBe(false)

        yield* sql`ALTER TABLE jev_inference_handoffs DISABLE TRIGGER USER`
        yield* sql`UPDATE jev_inference_handoffs
          SET payload = jsonb_set(payload, '{disposition,status}', '"SOURCE_INFEASIBLE"'::jsonb)
          WHERE request_id = ${firstResolved.requestId}`
        yield* sql`ALTER TABLE jev_inference_handoffs ENABLE TRIGGER USER`
        expect(
          (yield* sql<{ readonly needs: boolean }>`
              SELECT inference_expense_source_needs_quotes(${firstResolved.requestId}) AS needs
            `)[0]?.needs,
        ).toBe(true)
      }),
    )
  }, 60_000)

  test('SAVEPOINT subtransaction inserts fall back transparently and succeed across all triggers and queries', async () => {
    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        yield* seedAuthorityAndCycle(sql, sharedBundle)
        const { plan } = sharedBundle.batch

        yield* sql.withTransaction(
          Effect.gen(function* () {
            yield* sql`SAVEPOINT sp_subxid`
            yield* insertAllSixV60Tables(sql, sharedBundle, { includeWork: true })
            yield* sql`RELEASE SAVEPOINT sp_subxid`
          }),
        )

        // Confirm subtransaction insert indeed produced xmin <> inserted_xid::xid on all 6 tables.
        const [subxidCheck] = yield* sql<{
          readonly obs_subxid: boolean
          readonly plan_subxid: boolean
          readonly result_subxid: boolean
          readonly req_subxid: boolean
          readonly handoff_subxid: boolean
          readonly receipt_subxid: boolean
          readonly work_sha_ok: boolean
        }>`
          SELECT
            (SELECT xmin <> inserted_xid::xid FROM intraday_candidate_observations WHERE content_hash = ${plan.observationHash}) AS obs_subxid,
            (SELECT xmin <> inserted_xid::xid FROM jev_batch_plans WHERE batch_id = ${plan.batchId}) AS plan_subxid,
            (SELECT xmin <> inserted_xid::xid FROM jev_batch_results WHERE batch_id = ${plan.batchId}) AS result_subxid,
            (SELECT bool_and(xmin <> inserted_xid::xid) FROM jev_evaluation_requests) AS req_subxid,
            (SELECT bool_and(xmin <> inserted_xid::xid) FROM jev_inference_handoffs) AS handoff_subxid,
            (SELECT bool_and(xmin <> inserted_xid::xid) FROM jev_evaluation_receipts) AS receipt_subxid,
            (SELECT w.source_sha256 = pg_catalog.sha256(pg_catalog.convert_to(candidate_observation_payload(o.payload)::text, 'UTF8'))
              FROM jev_inference_work w
              JOIN jev_batch_plans p USING (batch_id)
              JOIN intraday_candidate_observations o ON o.content_hash = p.observation_hash
              WHERE w.batch_id = ${plan.batchId}) AS work_sha_ok
        `
        expect(subxidCheck).toEqual({
          obs_subxid: true,
          plan_subxid: true,
          result_subxid: true,
          req_subxid: true,
          handoff_subxid: true,
          receipt_subxid: true,
          work_sha_ok: true,
        })

        // All downstream paths must succeed seamlessly via payload fallback.
        const queries = makeCycleQueries(sql)
        const persistDecisionWithEvidence = queries.persistDecisionWithEvidence
        expect(yield* queries.decisionEvidenceMismatch(sharedBundle.doc)).toBeNull()
        const persisted = yield* sql.withTransaction(
          Effect.gen(function* () {
            const res = yield* persistDecisionWithEvidence(sharedBundle.doc.bindings.cycleId, sharedBundle.doc)
            if (res.decisionHash !== null) {
              yield* sql`UPDATE autonomous_cycles
                SET snapshot_id = ${sharedBundle.doc.bindings.snapshotId},
                    decision_hash = ${res.decisionHash},
                    state_version = state_version + 1,
                    updated_at = ${sharedBundle.doc.createdAt}
                WHERE cycle_id = ${sharedBundle.doc.bindings.cycleId}`
            }
            return res
          }),
        )
        expect(persisted.mismatch).toBeNull()
        expect(persisted.decisionHash).toBe(sharedBundle.doc.contentHash)

        const [evidence] = yield* sql`
          SELECT cycle_decision_document(d.document)::text = ${sql.json(sharedBundle.doc)}::jsonb::text AS exact,
            NOT (d.document #> '{strategyDecision,evidence}') ?| ARRAY['observation','batchPlan','batchResult'] AS compact,
            o.payload #>> '{manifest,schemaVersion}' AS marker,
            m.document_digest = encode(sha256(convert_to(cycle_decision_document(d.document)::text, 'UTF8')), 'hex') AS sealed,
            d.batch_id = ${plan.batchId} AND d.observation_hash = ${plan.observationHash} AS linked
          FROM autonomous_cycle_shadow_decisions d JOIN intraday_candidate_observations o ON o.content_hash=d.observation_hash
          JOIN execution_shadow_decision_metadata m ON m.cycle_id=d.cycle_id AND m.decision_hash=d.decision_hash
          WHERE d.cycle_id = ${sharedBundle.doc.bindings.cycleId}`
        expect(evidence).toEqual({
          exact: true,
          compact: true,
          marker: 'bayn.candidate-manifest-ref.v1',
          sealed: true,
          linked: true,
        })

        const firstResolved = sharedBundle.batch.batchResult.candidates.find(
          (c) => c.status === JevCandidateResultStatus.Resolved,
        )
        if (firstResolved === undefined || firstResolved.status !== JevCandidateResultStatus.Resolved)
          throw new Error('Expected resolved candidate')
        const [needsRow] = yield* sql<{ readonly needs: boolean }>`
          SELECT inference_expense_source_needs_quotes(${firstResolved.requestId}) AS needs
        `
        expect(needsRow?.needs).toBe(true)
      }),
    )
  }, 60_000)

  test('enqueue_inference_expense_source suppresses premature pending rows and pg_notify wakes on unresolved v60 handoffs and receipts', async () => {
    await runtime.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const sql = yield* PgClient.PgClient
          yield* seedAuthorityAndCycle(sql, sharedBundle)

          const { fixture, batch } = sharedBundle
          const { plan, batchResult } = batch
          const obs = fixture.observation.payload
          const firstResolved = batchResult.candidates.find((c) => c.status === JevCandidateResultStatus.Resolved)
          if (firstResolved === undefined || firstResolved.status !== JevCandidateResultStatus.Resolved)
            throw new Error('Expected resolved candidate')
          const firstReq = plan.candidates.find(
            (c) => c.status === JevCandidatePlanStatus.Requested && c.request.requestId === firstResolved.requestId,
          )
          if (firstReq === undefined || firstReq.status !== JevCandidatePlanStatus.Requested)
            throw new Error('Expected requested candidate')
          const firstReceipt = firstResolved.receipt
          if (firstReceipt === null || firstReceipt.outcome.status !== 'COMPLETED')
            throw new Error('Expected completed receipt')
          const firstHandoff = firstReceipt.outcome.completion.handoff

          // Insert observation, plan, and request BEFORE starting LISTEN so plan wake is already drained.
          yield* sql`INSERT INTO intraday_candidate_observations (content_hash, cycle_id, observed_at, payload)
            VALUES (${plan.observationHash}, ${plan.cycleId}, ${obs.observedAt}::timestamptz, ${sql.json(obs)})`
          yield* sql`INSERT INTO jev_batch_plans (batch_id, cycle_id, authority_generation_hash, observation_hash, payload)
            VALUES (${plan.batchId}, ${plan.cycleId}, ${plan.authorityGenerationHash}, ${plan.observationHash}, ${sql.json(plan)})`
          yield* sql`INSERT INTO jev_evaluation_requests (request_id, cycle_id, authority_generation_hash, payload)
            VALUES (${firstReq.request.requestId}, ${firstReq.request.cycleId}, ${firstReq.request.authorityGenerationHash}, ${sql.json(firstReq.request)})`

          const accountNotifications = yield* sql.listen('bayn_inference_expense_account')

          // 1. Insert handoff (unresolved v60): must NOT enqueue pending row or fire pg_notify.
          yield* sql`INSERT INTO jev_inference_handoffs (request_id, handoff_hash, payload)
            VALUES (${firstResolved.requestId}, ${firstHandoff.handoffHash}, ${sql.json(firstHandoff)})`
          expect(
            yield* sql`SELECT request_id FROM inference_expense_source_pending WHERE request_id = ${firstResolved.requestId}`,
          ).toEqual([])
          yield* sql.notify('bayn_inference_expense_account', 'barrier-after-handoff')
          expect((yield* Queue.take(accountNotifications)).payload).toBe('barrier-after-handoff')

          // 2. Insert receipt without resolution (still unresolved v60): must NOT enqueue or fire pg_notify.
          yield* sql`INSERT INTO jev_evaluation_receipts (request_id, receipt_hash, payload)
            VALUES (${firstResolved.requestId}, ${firstReceipt.receiptHash}, ${sql.json(firstReceipt)})`
          expect(
            yield* sql`SELECT request_id FROM inference_expense_source_pending WHERE request_id = ${firstResolved.requestId}`,
          ).toEqual([])
          yield* sql.notify('bayn_inference_expense_account', 'barrier-after-receipt')
          expect((yield* Queue.take(accountNotifications)).payload).toBe('barrier-after-receipt')

          // 3. Insert resolution: MUST enqueue pending row and emit empty pg_notify wake.
          yield* sql`INSERT INTO jev_evaluation_resolutions (request_id, resolution_hash, payload)
            VALUES (${firstResolved.requestId}, ${firstResolved.resolution.resolutionHash}, ${sql.json(firstResolved.resolution)})`
          expect(
            yield* sql`SELECT request_id FROM inference_expense_source_pending WHERE request_id = ${firstResolved.requestId}`,
          ).toEqual([{ request_id: firstResolved.requestId }])
          expect((yield* Queue.take(accountNotifications)).payload).toBe('')
          yield* sql.notify('bayn_inference_expense_account', 'barrier-after-resolution')
          expect((yield* Queue.take(accountNotifications)).payload).toBe('barrier-after-resolution')
        }),
      ).pipe(Effect.timeout('15 seconds')),
    )
  }, 60_000)

  test('proves zero TOAST detoasts on persistDecisionWithEvidence, enforce_entry_inference_receipt, and inference_expense_source_needs_quotes', async () => {
    // Use a single-connection pool so measured work, pg_stat_force_next_flush(), and
    // pg_stat_clear_snapshot() execute on the exact same PostgreSQL backend.
    const singleConnRuntime = makeRuntime(database.url, 1)
    try {
      await singleConnRuntime.runPromise(
        Effect.gen(function* () {
          const sql = yield* PgClient.PgClient
          yield* seedAuthorityAndCycle(sql, sharedBundle)

          const { fixture, batch, doc } = sharedBundle
          const { plan, batchResult } = batch
          const obs = fixture.observation.payload
          const firstResolved = batchResult.candidates.find((c) => c.status === JevCandidateResultStatus.Resolved)
          if (firstResolved === undefined || firstResolved.status !== JevCandidateResultStatus.Resolved)
            throw new Error('Expected resolved candidate')
          const firstReceipt = firstResolved.receipt
          if (firstReceipt === null || firstReceipt.outcome.status !== 'COMPLETED')
            throw new Error('Expected completed receipt')
          const firstHandoff = firstReceipt.outcome.completion.handoff

          // Insert observation, plan, requests, and handoffs first so we can separately measure
          // enforce_entry_inference_receipt detoasting on TOASTed handoffs/requests!
          yield* sql`INSERT INTO intraday_candidate_observations (content_hash, cycle_id, observed_at, payload)
            VALUES (${plan.observationHash}, ${plan.cycleId}, ${obs.observedAt}::timestamptz, ${sql.json(obs)})`
          yield* sql`INSERT INTO jev_batch_plans (batch_id, cycle_id, authority_generation_hash, observation_hash, payload)
            VALUES (${plan.batchId}, ${plan.cycleId}, ${plan.authorityGenerationHash}, ${plan.observationHash}, ${sql.json(plan)})`
          for (const candidate of plan.candidates) {
            if (candidate.status !== JevCandidatePlanStatus.Requested) continue
            yield* sql`INSERT INTO jev_evaluation_requests (request_id, cycle_id, authority_generation_hash, payload)
              VALUES (${candidate.request.requestId}, ${candidate.request.cycleId}, ${candidate.request.authorityGenerationHash}, ${sql.json(candidate.request)})`
          }
          for (const candidate of batchResult.candidates) {
            if (candidate.status !== JevCandidateResultStatus.Resolved) continue
            if (candidate.receipt !== null && candidate.receipt.outcome.status === 'COMPLETED') {
              const h = candidate.receipt.outcome.completion.handoff
              yield* sql`INSERT INTO jev_inference_handoffs (request_id, handoff_hash, payload)
                VALUES (${candidate.requestId}, ${h.handoffHash}, ${sql.json(h)})`
            }
          }

          // Verify the base tables actually stored TOASTed payloads on disk (non-zero TOAST relation size).
          const toastSizes = yield* sql<{ readonly relname: string; readonly toast_bytes: string }>`
            SELECT c.relname, pg_relation_size(c.reltoastrelid)::text AS toast_bytes
            FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
            WHERE n.nspname = 'public'
              AND c.relname IN ('intraday_candidate_observations', 'jev_batch_plans', 'jev_evaluation_requests', 'jev_inference_handoffs')
          `
          for (const row of toastSizes) {
            expect(Number(row.toast_bytes)).toBeGreaterThan(0)
          }

          // Measure TOAST accesses during enforce_entry_inference_receipt (inserting all receipts).
          const beforeReceipts = yield* readToastBlockTotals(sql, ['jev_evaluation_requests', 'jev_inference_handoffs'])
          for (const candidate of batchResult.candidates) {
            if (candidate.status !== JevCandidateResultStatus.Resolved || candidate.receipt === null) continue
            yield* sql`INSERT INTO jev_evaluation_receipts (request_id, receipt_hash, payload)
              VALUES (${candidate.requestId}, ${candidate.receipt.receiptHash}, ${sql.json(candidate.receipt)})`
          }
          const afterReceipts = yield* readToastBlockTotals(sql, ['jev_evaluation_requests', 'jev_inference_handoffs'])
          expect(afterReceipts['jev_evaluation_requests']! - beforeReceipts['jev_evaluation_requests']!).toBe(0)
          expect(afterReceipts['jev_inference_handoffs']! - beforeReceipts['jev_inference_handoffs']!).toBe(0)

          // Finish resolutions + batch result.
          for (const candidate of batchResult.candidates) {
            if (candidate.status !== JevCandidateResultStatus.Resolved) continue
            yield* sql`INSERT INTO jev_evaluation_resolutions (request_id, resolution_hash, payload)
              VALUES (${candidate.requestId}, ${candidate.resolution.resolutionHash}, ${sql.json(candidate.resolution)})`
          }
          yield* sql`INSERT INTO jev_batch_results (batch_id, result_hash, payload)
            VALUES (${plan.batchId}, ${batchResult.resultHash}, ${sql.json(batchResult)})`

          const remainingToastSizes = yield* sql<{ readonly relname: string; readonly toast_bytes: string }>`
            SELECT c.relname, pg_relation_size(c.reltoastrelid)::text AS toast_bytes
            FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
            WHERE n.nspname = 'public'
              AND c.relname IN ('jev_evaluation_receipts', 'jev_batch_results')
          `
          for (const row of remainingToastSizes) {
            expect(Number(row.toast_bytes)).toBeGreaterThan(0)
          }

          // Measure TOAST accesses during inference_expense_source_needs_quotes on TOASTed request/handoff/receipt.
          const beforeExpense = yield* readToastBlockTotals(sql, [
            'jev_evaluation_requests',
            'jev_inference_handoffs',
            'jev_evaluation_receipts',
          ])
          for (const candidate of batchResult.candidates) {
            if (candidate.status !== JevCandidateResultStatus.Resolved) continue
            const [res] = yield* sql<{ readonly needs: boolean }>`
              SELECT inference_expense_source_needs_quotes(${candidate.requestId}) AS needs
            `
            expect(res?.needs).toBe(true)
          }
          const afterExpense = yield* readToastBlockTotals(sql, [
            'jev_evaluation_requests',
            'jev_inference_handoffs',
            'jev_evaluation_receipts',
          ])
          expect(afterExpense['jev_evaluation_requests']! - beforeExpense['jev_evaluation_requests']!).toBe(0)
          expect(afterExpense['jev_inference_handoffs']! - beforeExpense['jev_inference_handoffs']!).toBe(0)
          expect(afterExpense['jev_evaluation_receipts']! - beforeExpense['jev_evaluation_receipts']!).toBe(0)

          // Measure TOAST accesses during decisionEvidenceMismatch AND persistDecisionWithEvidence!
          const queries = makeCycleQueries(sql)
          const persistDecisionWithEvidence = queries.persistDecisionWithEvidence

          const beforeMismatch = yield* readToastBlockTotals(sql, [
            'intraday_candidate_observations',
            'jev_batch_plans',
            'jev_batch_results',
          ])
          expect(yield* queries.decisionEvidenceMismatch(doc)).toBeNull()
          const afterMismatch = yield* readToastBlockTotals(sql, [
            'intraday_candidate_observations',
            'jev_batch_plans',
            'jev_batch_results',
          ])
          expect(
            afterMismatch['intraday_candidate_observations']! - beforeMismatch['intraday_candidate_observations']!,
          ).toBe(0)
          expect(afterMismatch['jev_batch_plans']! - beforeMismatch['jev_batch_plans']!).toBe(0)
          expect(afterMismatch['jev_batch_results']! - beforeMismatch['jev_batch_results']!).toBe(0)

          const beforePersist = yield* readToastBlockTotals(sql, [
            'intraday_candidate_observations',
            'jev_batch_plans',
            'jev_batch_results',
          ])
          const persisted = yield* sql.withTransaction(
            Effect.gen(function* () {
              const res = yield* persistDecisionWithEvidence(doc.bindings.cycleId, doc)
              if (res.decisionHash !== null) {
                yield* sql`UPDATE autonomous_cycles
                  SET snapshot_id = ${doc.bindings.snapshotId},
                      decision_hash = ${res.decisionHash},
                      state_version = state_version + 1,
                      updated_at = ${doc.createdAt}
                  WHERE cycle_id = ${doc.bindings.cycleId}`
              }
              return res
            }),
          )
          expect(persisted.mismatch).toBeNull()
          expect(persisted.decisionHash).toBe(doc.contentHash)
          const afterPersist = yield* readToastBlockTotals(sql, [
            'intraday_candidate_observations',
            'jev_batch_plans',
            'jev_batch_results',
          ])
          expect(
            afterPersist['intraday_candidate_observations']! - beforePersist['intraday_candidate_observations']!,
          ).toBe(0)
          expect(afterPersist['jev_batch_plans']! - beforePersist['jev_batch_plans']!).toBe(0)
          expect(afterPersist['jev_batch_results']! - beforePersist['jev_batch_results']!).toBe(0)

          // Positive control: explicitly detoasting each of the 6 TOASTed tables MUST increment
          // toast_blks_read + toast_blks_hit > 0, proving our flushed counter catches real detoasts.
          const beforePositiveControl = yield* readToastBlockTotals(sql, BASE_TABLES)
          yield* sql`SELECT sum(length(payload::text)) FROM intraday_candidate_observations WHERE content_hash = ${plan.observationHash}`
          yield* sql`SELECT sum(length(payload::text)) FROM jev_batch_plans WHERE batch_id = ${plan.batchId}`
          yield* sql`SELECT sum(length(payload::text)) FROM jev_batch_results WHERE batch_id = ${plan.batchId}`
          yield* sql`SELECT sum(length(payload::text)) FROM jev_evaluation_requests WHERE request_id = ${firstResolved.requestId}`
          yield* sql`SELECT sum(length(payload::text)) FROM jev_inference_handoffs WHERE request_id = ${firstResolved.requestId}`
          yield* sql`SELECT sum(length(payload::text)) FROM jev_evaluation_receipts WHERE request_id = ${firstResolved.requestId}`
          const afterPositiveControl = yield* readToastBlockTotals(sql, BASE_TABLES)
          for (const table of BASE_TABLES) {
            expect(afterPositiveControl[table]! - beforePositiveControl[table]!).toBeGreaterThan(0)
          }

          // Verify EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) of the exact JEV evidence check in
          // persistDecisionWithEvidence uses payload_sha256 fast-path with zero TOAST reads.
          const docJson = JSON.stringify(doc)
          const explained = yield* sql`
            EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
            WITH decision_input AS MATERIALIZED (
              SELECT ${docJson}::jsonb AS document
            )
            SELECT EXISTS (
              SELECT 1 FROM jev_batch_plans AS plan
              JOIN jev_batch_results AS result USING (batch_id)
              JOIN intraday_candidate_observations AS observation ON observation.content_hash = plan.observation_hash
              LEFT JOIN jev_inference_work AS work ON work.batch_id = plan.batch_id
              WHERE plan.batch_id = ${plan.batchId}
                AND CASE
                  WHEN plan.inserted_xid IS NOT NULL
                    AND plan.xmin <> '2'::xid
                    AND plan.xmin = plan.inserted_xid::xid
                    AND plan.payload_sha256 IS NOT NULL
                  THEN plan.payload_sha256 = pg_catalog.sha256(pg_catalog.convert_to((decision_input.document #> '{strategyDecision,evidence,batchPlan}')::text, 'UTF8'))
                  ELSE plan.payload = (decision_input.document #> '{strategyDecision,evidence,batchPlan}')
                END
                AND result.result_hash = ${batchResult.resultHash}
                AND CASE
                  WHEN result.inserted_xid IS NOT NULL
                    AND result.xmin <> '2'::xid
                    AND result.xmin = result.inserted_xid::xid
                    AND result.payload_sha256 IS NOT NULL
                  THEN result.payload_sha256 = pg_catalog.sha256(pg_catalog.convert_to((decision_input.document #> '{strategyDecision,evidence,batchResult}')::text, 'UTF8'))
                  ELSE result.payload = (decision_input.document #> '{strategyDecision,evidence,batchResult}')
                END
                AND CASE
                  WHEN observation.inserted_xid IS NOT NULL
                    AND observation.xmin <> '2'::xid
                    AND observation.xmin = observation.inserted_xid::xid
                    AND observation.payload_sha256 IS NOT NULL
                  THEN observation.payload_sha256 = pg_catalog.sha256(pg_catalog.convert_to((decision_input.document #> '{strategyDecision,evidence,observation}')::text, 'UTF8'))
                  WHEN observation.inserted_xid IS NULL AND work.source_sha256 IS NOT NULL
                  THEN work.source_sha256 = pg_catalog.sha256(pg_catalog.convert_to((decision_input.document #> '{strategyDecision,evidence,observation}')::text, 'UTF8'))
                  ELSE observation.payload = (decision_input.document #> '{strategyDecision,evidence,observation}')
                END
                AND plan.cycle_id = ${doc.bindings.cycleId}
            ) AS matched
            FROM decision_input
          `
          const planText = JSON.stringify(explained)
          expect(planText).toContain('payload_sha256')
          expect(planText).toContain('"Actual Rows":1')

          // Keep reference to firstHandoff so lint stays clean.
          expect(firstHandoff.schemaVersion).toBe('bayn.entry-handoff.v6')
        }),
      )
    } finally {
      await singleConnRuntime.dispose()
    }
  }, 60_000)
})

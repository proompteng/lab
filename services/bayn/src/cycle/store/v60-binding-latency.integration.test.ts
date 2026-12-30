import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Worker } from 'node:worker_threads'
import { zstdDecompressSync } from 'node:zlib'
import { describe, expect, test } from 'bun:test'
import { NodeServices } from '@effect/platform-node'
import { PgClient } from '@effect/sql-pg'
import { Effect, Layer, Logger, ManagedRuntime, Redacted, Result, Schema, Tracer } from 'effect'
import { HttpClient, HttpClientResponse } from 'effect/http'
import { TestClock } from 'effect/testing'

import { BrokerRead, MarketCalendarObservationSchema } from '../../broker/alpaca/model'
import { BrokerEnvironment } from '../../broker/identity'
import type { FeatureFlagsRuntimeConfig } from '../../config/model'
import { CycleStore } from './model'
import { makeCycleStore, withWriterFenceCycleStore } from './postgres'
import { DecisionConstruction, makeDecisionConstruction } from '../../decision-construction'
import { CandidateObservationStoreLive } from '../../db/candidate-observation-postgres'
import { EntryInferenceJournalLive } from '../../db/entry-inference-postgres'
import { JevBatchStoreLive } from '../../db/jev-batch-postgres'
import { JevEvaluationStoreLive } from '../../db/jev-evaluation-postgres'
import { PostgresClientLive } from '../../db/postgres-client'
import { Authority, KillState } from '../../execution/contracts'
import { IntentStore } from '../../execution/intents/domain'
import { IntentStoreLive } from '../../execution/intents/postgres'
import { legacyAuthorityStateSchemaVersion } from '../../execution/legacy-wire'
import { strategyExecutionRiskPolicy } from '../../execution/risk-policy'
import { WriterFence, WriterFenceLive } from '../../execution/writer-fence'
import { BAYN_XENON_OBSERVED_RANKING_FLAG_KEY, BAYN_XENON_TRIPLE_RISK_FLAG_KEY } from '../../feature-flags/catalog'
import { BaynFeatureFlagsLive } from '../../feature-flags/service'
import { canonicalHashV1Result, sha256 } from '../../hash'
import type { SimulatedExecutionClock } from '../../intraday-replay/clock'
import { JevClientLive } from '../../jev/client'
import { nativeJevCycleDraft, nativeJevMarketInputs, xenonOpeningPortfolioAt } from '../../jev/native.test-support'
import { JevPurpose } from '../../jev/portfolio'
import { candidateJevProtocolV60Document } from '../../jev/protocol'
import { jevPricingQuery } from '../../jev/runtime'
import { makeV59Response, v59SessionFixture } from '../../jev/v59-xenon-cutover.test-support'
import type { V59XenonJevRequest } from '../../jev/v59-xenon-jev-questions'
import {
  IntradaySnapshotPurpose,
  type IntradayMarketDataService,
  type IntradaySnapshotQuery,
} from '../../market-data/intraday/model'
import { XenonHistorySource } from '../../market-data/intraday/xenon-history'
import { streamingSnapshotReference } from '../../market-data/streaming/reference'
import { regularEquitySessions } from '../../market-hours'
import { observeNativeEntry } from '../../observe-composition/entry-observation'
import {
  compileObserveStrategyDecision,
  prepareExecutionSessionBinding,
  prepareObserveDecisionReads,
  readObserveDecisionFacts,
} from '../../observe-composition/decision-builder/entry-observation'
import { buildCompiledCycleDecision } from '../../observe-composition/decision-builder/planning'
import { verifyDecisionBindingEvidence } from '../../observe-composition/recovery-driver/reconciliation-cache'
import type { ReconciliationPassResult } from '../../reconciler'
import { reconciledStateHash } from '../../reconciliation/broker-model'
import { makeJevStrategyRuntime } from '../../strategy'
import { makeIntradayMomentumTestSnapshot } from '../../strategy/intraday-momentum/test-support'
import { baynTestPostgresUrl } from '../../test-environment.test-support'
import { shortEntryBrokerReads } from '../../testing/entry-broker-reads.test-support'
import { resetAndMigratePostgresSchema } from '../../testing/postgres-schema.test-support'
import { provenance } from '../../testing/runtime-fixtures'
import { streamingFixtureFromRaw, streamingFixtureRequest } from '../../testing/streaming-market-fixture'

const testPostgresUrl = baynTestPostgresUrl
const PAPER_ACCOUNT_EQUITY_MICROS = '93005280000'
const PAPER_ACCOUNT_BP_MICROS = '372021120000'
const FLIPT_BASE_URL = 'http://flipt.test:8013'

const fliptConfig: FeatureFlagsRuntimeConfig = Object.freeze({
  enabled: true,
  url: FLIPT_BASE_URL,
  timeoutMs: 250,
  namespaceKey: 'default',
  entityId: 'bayn',
  cacheTtlMs: 0,
})

const describePg = testPostgresUrl === undefined ? describe.skip : describe

describePg('V60 binding latency PG 18.6 integration', () => {
  test('persists scaled 4MB V60 decision, folds pricing ref, skips readLocked and avoids intent detoast', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'bayn-v60-pg-'))
    try {
      await Bun.write(join(dir, 'package.json'), JSON.stringify({ type: 'module' }))
      const built = await Bun.build({
        entrypoints: [join(import.meta.dir, '../../decision-construction-worker.ts')],
        outdir: dir,
        target: 'node',
      })
      if (!built.success) throw new AggregateError(built.logs, 'worker build failed')
      const spawn = () => new Worker(join(dir, 'decision-construction-worker.js'))

      const minute = 210
      const { calendar, sessionDate } = streamingFixtureRequest()
      const open = regularEquitySessions(calendar).find((entry) => entry.date === sessionDate)!.openAt
      const openMs = Date.parse(open)
      const observedAt = new Date(openMs + (minute + 1) * 60_000 + 1_000).toISOString()
      const observedAtMs = Date.parse(observedAt)
      const basePortfolio = xenonOpeningPortfolioAt(observedAt)
      const accountId = `replay-${sha256('v60-binding-latency-int')}`
      const brokerStateBase = {
        ...basePortfolio.brokerState,
        account: {
          ...basePortfolio.brokerState.account,
          accountId,
          equityMicros: PAPER_ACCOUNT_EQUITY_MICROS,
          cashMicros: PAPER_ACCOUNT_EQUITY_MICROS,
          buyingPowerMicros: PAPER_ACCOUNT_BP_MICROS,
          observedAt,
        },
        positions: [],
        positionsObservedAt: observedAt,
        orders: [],
        ordersObservedAt: observedAt,
        unknownOrderCount: 0,
      }
      const stateHash = Result.getOrThrow(reconciledStateHash(brokerStateBase))
      const brokerState = {
        ...brokerStateBase,
        reconciliation: {
          ...brokerStateBase.reconciliation,
          accountId,
          expectedHash: stateHash,
          observedHash: stateHash,
          reconciledAt: observedAt,
        },
      }
      const { protocol, query } = nativeJevMarketInputs(JevPurpose.Entry, observedAt, candidateJevProtocolV60Document)
      const perSymbol = <T>(get: (symbol: string) => T) =>
        Object.fromEntries(query.candidateSymbols.map((symbol) => [symbol, get(symbol)]))
      const raw = makeIntradayMomentumTestSnapshot(
        protocol,
        query,
        perSymbol(() => 0.002),
        100,
        perSymbol(() => 10_000),
      )
      const rawBars = raw.bars.map((bar) => ({
        ...bar,
        close: Date.parse(bar.eventAt) === openMs + (minute - 30) * 60_000 ? 100 : 100.2,
        volume: 50_000,
      }))
      const { snapshot } = streamingFixtureFromRaw({ ...raw, bars: rawBars }, query)
      const { xenonHistory } = v59SessionFixture(query.candidateSymbols, accountId, observedAt, openMs, true, true)
      const draft = nativeJevCycleDraft(protocol, calendar, accountId, 'b'.repeat(64))
      const strategy = makeJevStrategyRuntime(protocol, provenance)
      const policy = Result.getOrThrow(strategyExecutionRiskPolicy(accountId, strategy, BrokerEnvironment.Sandbox))
      const policyHash = Result.getOrThrow(canonicalHashV1Result(policy))

      const makePricingSnapshot = (symbols: readonly string[], pricingAt: string) => {
        const pricingQuery = Result.getOrThrow(
          jevPricingQuery(draft, protocol, calendar, pricingAt, symbols, IntradaySnapshotPurpose.EntryPricing),
        )
        const endMs = Date.parse(pricingQuery.rangeEndAt)
        const quotes = symbols.map((symbol) => {
          const quote = snapshot.latestQuotes[symbol]!
          const eventAt = new Date(endMs).toISOString()
          return {
            ...quote,
            eventAt,
            ingestedAt: eventAt,
            bidPrice: 100.18,
            askPrice: 100.22,
            bidSize: 5_000,
            askSize: 5_000,
          }
        })
        const trades = symbols.flatMap((symbol) => {
          const trade = snapshot.trades.find((entry) => entry.symbol === symbol)!
          const print = (offset: number, relativeMs: number, price: number) => {
            const eventAt = new Date(endMs + relativeMs).toISOString()
            return { ...trade, sourceOffset: String(offset), eventAt, ingestedAt: eventAt, price }
          }
          return [print(1, -2_000, 100.2), print(2, 100, 100.2)]
        })
        return streamingFixtureFromRaw({ bars: [], quotes, trades }, pricingQuery).snapshot
      }
      const makeReconciliation = (at: string): ReconciliationPassResult => {
        const updatedBrokerStateBase = {
          ...brokerState,
          account: { ...brokerState.account, observedAt: at },
          positionsObservedAt: at,
          ordersObservedAt: at,
        }
        const updatedHash = Result.getOrThrow(reconciledStateHash(updatedBrokerStateBase))
        const updatedBrokerState = {
          ...updatedBrokerStateBase,
          reconciliation: {
            ...updatedBrokerStateBase.reconciliation,
            accountId,
            expectedHash: updatedHash,
            observedHash: updatedHash,
            reconciledAt: at,
          },
        }
        return {
          brokerState: updatedBrokerState,
          report: {
            reconciliation: updatedBrokerState.reconciliation,
            metrics: {
              brokerPollAgeMs: 0,
              oldestUnknownMutationAgeMs: 0,
              cashDifferenceMicros: '0',
              positionDifferenceMicros: '0',
              equityDifferenceMicros: '0',
              accountingExact: true,
              discrepancyCount: 0,
            },
          },
          riskContext: {
            tradingDate: sessionDate,
            authority: {
              schemaVersion: legacyAuthorityStateSchemaVersion,
              generationHash: 'b'.repeat(64),
              maximum: Authority.Execution,
              effective: Authority.Execution,
              kill: KillState.Clear,
              version: 2,
              updatedAt: at,
            },
            authorityObservedAt: at,
            unknownMutationCount: 0,
            dailyTradedNotionalMicros: '0',
            dayStartEquityMicros: PAPER_ACCOUNT_EQUITY_MICROS,
            peakEquityMicros: PAPER_ACCOUNT_EQUITY_MICROS,
            sessionDrawdown: {
              highWaterEquityMicros: PAPER_ACCOUNT_EQUITY_MICROS,
              maxDrawdownBpsFloor: 0,
              priorDenial: false,
            },
          },
        }
      }
      const fliptTransport = async (_url: string, init: RequestInit) => {
        const body = JSON.parse(String(init.body)) as { flagKey: string }
        const enabled =
          body.flagKey === BAYN_XENON_TRIPLE_RISK_FLAG_KEY || body.flagKey === BAYN_XENON_OBSERVED_RANKING_FLAG_KEY
        return new Response(
          JSON.stringify({
            enabled,
            flagKey: body.flagKey,
            reason: 'DEFAULT_EVALUATION_REASON',
            requestId: 'req-1',
            timestamp: observedAt,
            segmentKeys: [],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      const jevHttpClient = HttpClient.make((request) =>
        Effect.sync(() => {
          if (request.body._tag !== 'Uint8Array') throw new Error('Expected Uint8Array')
          const rawBody =
            request.headers['content-encoding'] === 'zstd' ? zstdDecompressSync(request.body.body) : request.body.body
          const parsed = JSON.parse(Buffer.from(rawBody).toString('utf8')) as V59XenonJevRequest
          return HttpClientResponse.fromWeb(
            request,
            new Response(JSON.stringify(makeV59Response(parsed)), { status: 200 }),
          )
        }),
      )
      const baseBrokerReads = shortEntryBrokerReads(makeReconciliation(observedAt).brokerState.account, observedAt)
      const brokerReadService = {
        ...baseBrokerReads,
        marketCalendar: (q: Parameters<BrokerRead['Service']['marketCalendar']>[0]) =>
          Effect.succeed({
            value: Schema.decodeUnknownSync(MarketCalendarObservationSchema)(calendar),
            evidence: { requestId: 'cal', status: 200, contentHash: 'f'.repeat(64), observedAt, query: q },
          }),
      } as unknown as BrokerRead['Service']
      const marketDataService: IntradayMarketDataService = {
        check: Effect.void,
        hasEntryFeature: () => Effect.succeed(true),
        loadSnapshot: (q: IntradaySnapshotQuery) =>
          Effect.succeed(
            q.purpose === IntradaySnapshotPurpose.EntryPricing
              ? makePricingSnapshot(q.symbols ?? [], q.observedAt)
              : snapshot,
          ),
        verifyReference: (snap) =>
          Effect.sync(() =>
            streamingSnapshotReference(
              snap.manifest.purpose === IntradaySnapshotPurpose.EntryPricing ? (snap as typeof snapshot) : snapshot,
            ),
          ),
      }
      const pgLayer = PostgresClientLive({
        operationTimeoutMs: 15_000,
        postgres: { url: Redacted.make(testPostgresUrl!), tls: false, caPath: '/unused' },
      })
      const runtime = ManagedRuntime.make(
        Layer.mergeAll(
          Logger.layer([]),
          BaynFeatureFlagsLive(fliptConfig, fliptTransport),
          Layer.succeed(BrokerRead, brokerReadService),
          Layer.succeed(XenonHistorySource, { load: () => Effect.succeed(xenonHistory) }),
          CandidateObservationStoreLive,
          JevBatchStoreLive,
          EntryInferenceJournalLive,
          Layer.effect(
            CycleStore,
            Effect.gen(function* () {
              const sql = yield* PgClient.PgClient
              const fence = yield* WriterFence
              const intents = yield* IntentStore
              const store = yield* makeCycleStore({
                clock: {
                  accountId,
                  sourceManifestHash: 'e'.repeat(64),
                  now: sql`execution_account_now(${accountId})`,
                } as unknown as SimulatedExecutionClock,
                openingPeakEquityMicros: PAPER_ACCOUNT_EQUITY_MICROS,
              })
              return withWriterFenceCycleStore(store, fence, intents)
            }),
          ),
          JevClientLive(Redacted.make('test-key'), 10_000).pipe(
            Layer.provide(Layer.succeed(HttpClient.HttpClient, jevHttpClient)),
          ),
          Layer.effect(DecisionConstruction, makeDecisionConstruction(spawn)),
        ).pipe(
          Layer.provideMerge(IntentStoreLive),
          Layer.provideMerge(JevEvaluationStoreLive),
          Layer.provideMerge(WriterFenceLive),
          Layer.provideMerge(pgLayer),
          Layer.provideMerge(NodeServices.layer),
        ),
      )

      try {
        await runtime.runPromise(
          Effect.gen(function* () {
            yield* TestClock.setTime(observedAtMs)
            const sql = yield* PgClient.PgClient
            yield* resetAndMigratePostgresSchema
            const initialAt = new Date(observedAtMs - 1000).toISOString()
            const r = brokerState.reconciliation
            yield* sql`INSERT INTO authority_generations(generation_hash,schema_version,maximum,authority_version,activated_at)
              VALUES (${'d'.repeat(64)},'bayn.authority-generation-history.v1','OBSERVE',1,${initialAt})`
            yield* sql`INSERT INTO reconciliations(reconciliation_id,schema_version,account_id,expected_hash,observed_hash,content_hash,status,discrepancies,reconciled_at)
              VALUES (${r.reconciliationId},${r.schemaVersion},${accountId},${r.expectedHash},${r.observedHash},${r.contentHash},'EXACT','[]'::jsonb,${observedAt})`
            const protocolParamHash = yield* Effect.fromResult(canonicalHashV1Result(protocol))
            yield* sql`INSERT INTO authority_generations(generation_hash,schema_version,activation_schema_version,
              previous_generation_hash,maximum,authority_version,activation_source_revision,activation_image_repository,
              activation_image_digest,strategy_name,strategy_behavior_hash,strategy_parameter_hash,strategy_parameter_schema_version,
              strategy_protocol_hash,account_id,broker_identity_schema_version,broker_identity_hash,broker_provider,broker_environment,
              risk_policy_hash,proof_plan_hash,reconciliation_id,reconciliation_content_hash,research_plan_hash,activated_at)
              VALUES (${'b'.repeat(64)},'bayn.authority-generation-history.v1','bayn.paper-authority-generation.v3',${'d'.repeat(64)},
              'PAPER',2,${provenance.sourceRevision},${provenance.image.repository},${provenance.image.digest},
              'jev',${provenance.strategy.behaviorHash},${protocolParamHash},${protocol.schemaVersion},
              ${draft.identity.strategyProtocolHash},${accountId},'bayn.broker-identity.v2',${'9'.repeat(64)},'alpaca','sandbox',
              ${policyHash},${'8'.repeat(64)},${r.reconciliationId},${r.contentHash},${'7'.repeat(64)},${observedAt})`
            yield* sql`INSERT INTO authority_state(schema_version,generation_hash,maximum,effective,kill_state,reason,version,updated_at)
              VALUES ('bayn.paper-authority.v1',${'d'.repeat(64)},'OBSERVE','OBSERVE','CLEAR',NULL,1,${initialAt})`
            yield* sql`UPDATE authority_state SET generation_hash=${'b'.repeat(64)},maximum='PAPER',effective='PAPER',version=2,updated_at=${observedAt} WHERE singleton`
            yield* sql`INSERT INTO valuations(valuation_id,schema_version,account_id,source_hash,cash_micros,
              long_market_value_micros,short_market_value_micros,equity_micros,as_of)
              VALUES (${'6'.repeat(64)},'bayn.paper-valuation.v1',${accountId},${'5'.repeat(64)},${PAPER_ACCOUNT_EQUITY_MICROS},0,0,${PAPER_ACCOUNT_EQUITY_MICROS},${observedAt})`

            const cycles = yield* CycleStore
            yield* cycles.acquire(draft, observedAt)
            yield* sql`INSERT INTO simulated_execution_clocks(account_id,source_manifest_hash,observed_at)
              VALUES (${accountId},${'e'.repeat(64)},${observedAt})`
            const { cycle } = yield* cycles.activate(draft.identity.cycleId, observedAt)

            const input = {
              authorityGenerationHash: 'b'.repeat(64),
              cycle,
              executionModel: protocol.executionModel,
              policy,
              strategy,
              reconcile: Effect.succeed(makeReconciliation(observedAt)),
              reconcileForPricing: () =>
                Effect.succeed({ reconciliation: makeReconciliation(observedAt), freshUntil: observedAtMs + 30_000 }),
              intradayMarketData: marketDataService,
            }
            const prep = yield* Effect.fromResult(prepareObserveDecisionReads(input))
            const read = yield* readObserveDecisionFacts(input, prep, Authority.Execution)
            const sessionBinding = yield* Effect.fromResult(prepareExecutionSessionBinding(input, read.facts))
            const { compiled, facts } = yield* compileObserveStrategyDecision(
              input,
              read.facts,
              sessionBinding,
              Authority.Execution,
              read.portfolio,
              observeNativeEntry,
            )
            const document = yield* buildCompiledCycleDecision(
              input,
              { authorityRequirement: Authority.Execution, documentMode: Authority.Execution },
              compiled,
              facts,
            )
            const evidence = yield* verifyDecisionBindingEvidence(marketDataService, document)

            const sqlQueries: string[] = []
            const recordingTracer = Tracer.make({
              span: (options) => {
                const s = Tracer.nativeTracer.span(options)
                const origEnd = s.end.bind(s)
                s.end = (endTime, exit) => {
                  const qText = s.attributes.get('db.query.text')
                  if (typeof qText === 'string') {
                    sqlQueries.push(qText.replace(/\s+/g, ' ').trim())
                  }
                  return origEnd(endTime, exit)
                }
                return s
              },
            })

            const first = yield* cycles
              .bindDecision(cycle.identity.cycleId, document, document.createdAt, evidence)
              .pipe(Effect.provideService(Tracer.Tracer, recordingTracer))
            expect(first.changed).toBe(true)

            const replay = yield* cycles.bindDecision(cycle.identity.cycleId, document, document.createdAt, evidence)
            expect(replay.changed).toBe(false)

            // Verify persisted metadata (including 0272 protection columns), reference targets, and intents
            const [metaRow] = yield* sql<{
              readonly strategy_decision_schema_version: string | null
              readonly protocol_schema_version: string | null
              readonly protocol_position_policy: string | null
              readonly strategy_exit_plans: unknown
              readonly target_plan_targets: unknown
            }>`
              SELECT strategy_decision_schema_version, protocol_schema_version, protocol_position_policy,
                     strategy_exit_plans, target_plan_targets
              FROM execution_shadow_decision_metadata WHERE cycle_id = ${cycle.identity.cycleId}
            `
            expect(metaRow).toBeDefined()
            expect(metaRow!.strategy_decision_schema_version).toBe('bayn.jev-entry-target.v7')
            expect(metaRow!.protocol_schema_version).toBe('bayn.jev.protocol.v60')
            expect(metaRow!.protocol_position_policy).toBe('equity-long-short')
            expect(metaRow!.strategy_exit_plans).toBeDefined()
            expect(Array.isArray(metaRow!.target_plan_targets)).toBe(true)
            const [refTargetCount] = yield* sql<{ count: string }>`
              SELECT count(*)::text AS count FROM execution_decision_reference_targets
              WHERE cycle_id = ${cycle.identity.cycleId}
            `
            expect(Number(refTargetCount?.count)).toBeGreaterThanOrEqual(1)

            // Verify tampered protection plan is rejected with 23514
            const [intentRow] = yield* sql<{
              readonly schema_version: string
              readonly authority_generation_hash: string
              readonly strategy_name: string
              readonly cycle_id: string
              readonly decision_hash: string
              readonly policy_hash: string
              readonly account_id: string
              readonly symbol: string
              readonly side: string
              readonly order_type: string
              readonly time_in_force: string
              readonly quantity_atoms: string
              readonly notional_limit_micros: string
              readonly limit_price_micros: string
              readonly protection: Record<string, unknown>
              readonly created_at: string
              readonly updated_at: string
            }>`
              SELECT * FROM intents WHERE cycle_id = ${cycle.identity.cycleId} LIMIT 1
            `
            expect(intentRow).toBeDefined()
            const badProtection = { ...intentRow!.protection, stopPriceMicros: '1' }
            const tamperResult = yield* sql`
              INSERT INTO intents (
                intent_id, schema_version, authority_generation_hash, strategy_name, cycle_id,
                decision_hash, policy_hash, account_id, client_order_id, symbol, side, order_type,
                time_in_force, quantity_atoms, notional_limit_micros, limit_price_micros,
                protection, state, created_at, updated_at
              ) VALUES (
                ${'a'.repeat(64)}, ${intentRow!.schema_version}, ${intentRow!.authority_generation_hash},
                ${intentRow!.strategy_name}, ${intentRow!.cycle_id}, ${intentRow!.decision_hash},
                ${intentRow!.policy_hash}, ${intentRow!.account_id}, 'b1_tamper_test',
                ${intentRow!.symbol}, ${intentRow!.side}, ${intentRow!.order_type},
                ${intentRow!.time_in_force}, ${intentRow!.quantity_atoms},
                ${intentRow!.notional_limit_micros}, ${intentRow!.limit_price_micros},
                ${JSON.stringify(badProtection)}::jsonb, 'PLANNED', ${intentRow!.created_at}, ${intentRow!.updated_at}
              )
            `.pipe(Effect.flip)
            const readCode = (err: unknown): unknown => {
              if (typeof err !== 'object' || err === null) return undefined
              const record = err as { code?: unknown; cause?: unknown; reason?: unknown }
              if (record.code !== undefined) return record.code
              return readCode(record.reason) ?? readCode(record.cause)
            }
            expect(String(readCode(tamperResult))).toBe('23514')

            // Red-before-green: no separate ENTRY_PRICING snapshot ref upsert before combinedSQL,
            // and UPDATE autonomous_cycles returns updated row without a second readLocked SELECT.
            const separateSnapRef = sqlQueries.filter(
              (q) => q.includes('WITH candidate AS MATERIALIZED') && q.includes('streaming_snapshot_references'),
            )
            expect(separateSnapRef.length).toBe(0)
            const lockedCycleSelects = sqlQueries.filter(
              (q) => q.includes('FROM autonomous_cycles') && q.includes('FOR UPDATE'),
            )
            expect(lockedCycleSelects.length).toBe(1)

            // Divergent manifest on replay must be rejected as conflict.
            const firstRef = evidence.streamingSnapshotReferences?.[0]
            expect(firstRef).toBeDefined()
            const divergentRef = Object.freeze({
              ...firstRef!,
              manifest: { ...firstRef!.manifest, epoch: 'divergent-epoch' },
            })
            const divergentErr = yield* cycles
              .bindDecision(cycle.identity.cycleId, document, document.createdAt, {
                streamingSnapshotReferences: [divergentRef],
              })
              .pipe(Effect.flip)
            expect(divergentErr.failure).toBe('conflict')

            // Tampered Jev decision hash/evidence on replay must be rejected as conflict/invariant.
            if (document.mode !== 'PAPER') throw new Error('Expected PAPER document')
            const tamperedDoc: typeof document = {
              ...document,
              bindings: { ...document.bindings, reconciliationHash: '0'.repeat(64) },
            }
            const mismatchErr = yield* cycles
              .bindDecision(cycle.identity.cycleId, tamperedDoc, document.createdAt, evidence)
              .pipe(Effect.flip)
            expect(['conflict', 'invariant', 'decode']).toContain(mismatchErr.failure)
          }).pipe(Effect.provide(TestClock.layer())),
        )
      } finally {
        await runtime.dispose()
      }
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }, 60_000)
})

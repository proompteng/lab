import { expect } from 'bun:test'
import { PgClient } from '@effect/sql-pg'
import { Clock, Effect, Ref, Result, Schema } from 'effect'
import { TestClock } from 'effect/testing'

import {
  AssetClass,
  AssetExchange,
  type AssetReadPurpose,
  AssetStatus,
  MarketCalendarResponseSchema,
} from '../../broker/alpaca/model'
import { normalizeAssetResult } from '../../broker/alpaca/normalizers'
import { CycleTerminalReason } from '../../cycle/model'
import { DecisionReadinessReason } from '../../cycle/runner/readiness'
import { MutationStore, MutationStoreError } from '../../execution/mutations/model'
import { JevClient } from '../../jev/client'
import { decodeJevEvaluationRequest } from '../../jev/evidence'
import { currentEquityMarketProfile as equityMarketProfile } from '../../jev/markets'
import { decodeStagedCheckpoint } from '../../jev/staged-checkpoint'
import {
  advanceHistoricalMarketCursor,
  type HistoricalMarketArrival,
  type HistoricalMarketCursor,
} from '../../market-data/streaming/historical'
import { observedQuoteAt } from '../../market-data/streaming/projection'
import { OperationDeadlineClock } from '../../operation-timeout'
import { currentUtcInstant, utcInstantFromEpochMillis } from '../../time'
import { makeReplayBroker, ReplayBrokerFailure } from '../broker'
import { makeSimulatedExecutionClock } from '../clock'
import { makeReplayInferenceBudget, makeReplayInferenceTiming } from '../inference-timing'
import { makeReplayExecutionRuntime } from '../runtime'
import type { RuntimeScenarioFixture } from './fixture-setup.test-support'
import type { RuntimeScenarioFlags } from './scenarios.test-support'

export const makeRuntimeScenarioContext = (flags: RuntimeScenarioFlags, prepared: RuntimeScenarioFixture) =>
  Effect.gen(function* () {
    const {
      scenario,
      protectionCaptureExpiry,
      protectionCaptureRace,
      protectionAdmissionRace,
      protectionTransmissionRace,
      momentum,
      untouchedExpiry,
      acceptedCancel,
      latencyStress,
      clockDelay,
      slippedExit,
      partialEntryReentry,
      measured,
      sessionCloseLifecycle,
      restingDayLifecycle,
    } = flags
    const {
      eligibleEntrySymbols,
      fixture,
      initialAtMs,
      lifecycleArrivals,
      closeAtMs,
      strategyRuntime,
      runId,
      source,
      accountId,
      config,
      shared,
    } = prepared

    const initialMs = Date.parse(fixture.query.observedAt)
    yield* TestClock.setTime(initialMs)
    const sql = yield* PgClient.PgClient

    const verifyMeasuredEntryStages = Effect.gen(function* () {
      const rows = yield* Schema.decodeUnknownEffect(
        Schema.Array(
          Schema.Struct({
            request: Schema.Unknown,
            claims: Schema.Unknown,
            terminals: Schema.Unknown,
            skips: Schema.Unknown,
          }),
        ),
      )(
        yield* sql`SELECT request.payload AS request,
        coalesce((SELECT jsonb_agg(payload) FROM jev_staged_dispatch_claims WHERE request_id=request.request_id),'[]'::jsonb) AS claims,
        coalesce((SELECT jsonb_agg(payload) FROM jev_staged_terminal_receipts WHERE request_id=request.request_id),'[]'::jsonb) AS terminals,
        coalesce((SELECT jsonb_agg(payload) FROM jev_staged_skip_receipts WHERE request_id=request.request_id),'[]'::jsonb) AS skips
        FROM jev_evaluation_requests request`,
      )
      const symbols: string[] = []
      for (const row of rows) {
        const request = Result.getOrThrow(decodeJevEvaluationRequest(row.request))
        symbols.push(request.symbol)
        const checkpoint = Result.getOrThrow(
          decodeStagedCheckpoint(request, { claims: row.claims, terminals: row.terminals, skips: row.skips }),
        )
        const chart = checkpoint.terminals.find((terminal) => terminal.stage === 'CHART')
        if (chart?.outcome.status !== 'RECEIVED') throw new Error('Missing measured CHART receipt')
        const chartInference = chart.outcome.inference
        expect(
          shared.measuredCalls.filter(
            (call) => call.stage === 'CHART' && call.requestHash === chartInference.requestHash,
          ),
        ).toHaveLength(1)
        expect(checkpoint.claims.map((claim) => claim.stage)).toEqual(['CHART'])
        expect(checkpoint.terminals.map((terminal) => terminal.stage)).toEqual(['CHART'])
        expect(checkpoint.skips).toEqual([])
      }
      expect(symbols.toSorted()).toEqual(eligibleEntrySymbols.toSorted())
      expect(shared.measuredCalls.filter((call) => call.stage === 'BASE_START')).toEqual([])
      expect(shared.measuredCalls.filter((call) => call.stage === 'CHART')).toHaveLength(eligibleEntrySymbols.length)
      expect(shared.measuredCalls.filter((call) => call.stage === 'JEV')).toHaveLength(eligibleEntrySymbols.length)
      expect(shared.measuredCalls).toHaveLength(2 * eligibleEntrySymbols.length)
    })

    const providerClock = yield* TestClock.make()
    const clock = yield* makeSimulatedExecutionClock(runId, source.sourceManifestHash, providerClock)
    let cursor: HistoricalMarketCursor = {
      ...fixture.cursor,
      source,
      runId,
      projection: { ...fixture.cursor.projection, epoch: `historical-${runId}` },
    }
    const getCursor = () => cursor
    const advanceCursorArrivals = (arrivals: readonly HistoricalMarketArrival[]) =>
      Effect.gen(function* () {
        for (const arrival of arrivals) {
          cursor = yield* Effect.fromResult(advanceHistoricalMarketCursor(cursor, arrival))
        }
      })

    let nextLifecycleArrival = 0
    let marketBroker: Effect.Success<ReturnType<typeof makeReplayBroker>> | undefined
    const advanceMarketTo = (atMs: number) =>
      Effect.gen(function* () {
        while (nextLifecycleArrival < lifecycleArrivals.length) {
          const arrival = lifecycleArrivals[nextLifecycleArrival]
          if (arrival === undefined || arrival.availableAtMs > atMs) break
          const previousQuotes = cursor.projection.quotes
          cursor = yield* Effect.fromResult(advanceHistoricalMarketCursor(cursor, arrival))
          const changedQuote = [...cursor.projection.quotes].find(
            ([symbol, quote]) => previousQuotes.get(symbol) !== quote,
          )?.[1]
          if (marketBroker !== undefined) yield* marketBroker.observeMarket(arrival.availableAtMs, changedQuote ?? null)
          nextLifecycleArrival += 1
        }
        yield* clock.advanceTo(utcInstantFromEpochMillis(atMs))
        yield* TestClock.setTime(atMs)
      })

    const provider = yield* JevClient
    shared.measuredProviderClock = providerClock
    yield* providerClock.setTime(Date.parse('2026-09-21T12:00:00.000Z'))
    const timing = measured
      ? yield* makeReplayInferenceTiming({
          budget: makeReplayInferenceBudget(1000),
          measureDatabaseTime: (operation) => operation,
          providers: { jev: provider },
          providerClock,
          advanceTo: (atMs) =>
            advanceMarketTo(atMs).pipe(
              Effect.tap(() =>
                scenario === 'measured-bootstrap-delay' || clockDelay ? providerClock.adjust(5) : Effect.void,
              ),
              Effect.mapError((cause) => new ReplayBrokerFailure({ message: 'Measured clock advance failed', cause })),
            ),
          advanceDeadlineTo: (atMs) =>
            clock.advanceTo(utcInstantFromEpochMillis(atMs)).pipe(
              Effect.andThen(TestClock.setTime(atMs)),
              Effect.andThen(
                scenario === 'measured-bootstrap-delay' || clockDelay ? providerClock.adjust(5) : Effect.void,
              ),
              Effect.mapError((cause) => new ReplayBrokerFailure({ message: 'Measured clock advance failed', cause })),
            ),
          excludedSourceMillis: Effect.succeed(0),
          retain: (call) =>
            Effect.gen(function* () {
              shared.measuredCalls.push(call)
              if (
                scenario === 'measured-entry-expired' &&
                shared.measuredCalls.filter((item) => item.stage === 'JEV').length === eligibleEntrySymbols.length
              )
                yield* providerClock.adjust(11_000)
            }),
        })
      : undefined

    const broker = yield* makeReplayBroker({
      runId,
      sourceManifestHash: source.sourceManifestHash,
      openingCashMicros: '100000000000',
      protocol: { ...fixture.protocol, ...equityMarketProfile },
      assumptions: {
        latencyMs: 10,
        slippageBps: slippedExit ? 1 : 0,
        availableLiquidityPpm:
          scenario === 'recovery' || acceptedCancel || scenario === 'measured-zero-fill-reentry'
            ? 1
            : partialEntryReentry
              ? 100000
              : scenario === 'recovery-filled' || (!momentum && scenario === 'partial-exit-reentry')
                ? 200000
                : 1000000,
        feeMultiplierPpm: 1000000,
      },
      fractionalTrading: false,
      calendar: Result.getOrThrow(
        Schema.decodeUnknownResult(MarketCalendarResponseSchema)(
          scenario === 'closed-calendar'
            ? []
            : scenario === 'no-trade-finalization'
              ? [
                  ...fixture.input.calendar,
                  {
                    session_open: '0930',
                    session_close: '1600',
                    date: '2026-09-08',
                    open: '09:30',
                    close: '16:00',
                  },
                ]
              : fixture.input.calendar,
        ),
      ),
      assets: equityMarketProfile.universe.map((symbol, index) =>
        Result.getOrThrow(
          normalizeAssetResult(
            {
              id: `12345678-1234-4234-8234-${String(index).padStart(12, '0')}`,
              symbol,
              class: AssetClass.UsEquity,
              exchange: AssetExchange.Nasdaq,
              status: AssetStatus.Active,
              tradable: true,
              fractionable: true,
            },
            symbol,
            fixture.query.observedAt,
          ),
        ),
      ),
      quoteAt: (symbol, atMs, quoteSource) =>
        Effect.succeed(observedQuoteAt(cursor.projection, symbol, atMs, quoteSource)),
      ...(timing === undefined ? {} : { submissionTime: timing.currentUtcInstant }),
      advanceToArrival: (atMs) =>
        advanceMarketTo(atMs).pipe(
          Effect.mapError((cause) => new ReplayBrokerFailure({ message: 'Cannot advance test arrival clock', cause })),
        ),
    })
    marketBroker = broker

    const passes = yield* Ref.make<Array<Parameters<import('../../app').RecordAutonomousCyclePass>[0]>>([])
    const stallReconciliation = yield* Ref.make(false)
    const interrupted = yield* Ref.make(false)
    const injectProtectionTransmissionRace = yield* Ref.make(false)
    const raceCapture = yield* Ref.make<Effect.Effect<void> | undefined>(undefined)
    const notificationConnection =
      protectionAdmissionRace || protectionTransmissionRace ? yield* sql.reserve : undefined
    const recordRacingNotification = Effect.gen(function* () {
      if (notificationConnection === undefined) throw new Error('Missing independent notification connection')
      const now = yield* currentUtcInstant
      yield* notificationConnection
        .executeUnprepared(
          "INSERT INTO broker_source_events (account_id, event_id, source_revision, received_at, event_kind) VALUES ($1, $2, $3, $4::timestamptz, 'LEGACY_RECEIPT')",
          [accountId, 'c'.repeat(64), 'a'.repeat(40), now],
          undefined,
        )
        .pipe(Effect.orDie)
    })

    const wrapAssetBySymbol = (next: typeof broker.read.assetBySymbol) => (symbol: string, purpose: AssetReadPurpose) =>
      Ref.getAndSet(injectProtectionTransmissionRace, false).pipe(
        Effect.flatMap((inject) => (inject ? recordRacingNotification : Effect.void)),
        Effect.andThen(next(symbol, purpose)),
      )

    const runtimeInput = {
      decisionLatencyStress: latencyStress
        ? {
            p95FullBatchMs: scenario === 'latency-stress-expired' ? 15_000 : 1_000,
            advanceTo: (at: number) =>
              advanceMarketTo(at).pipe(
                Effect.mapError(
                  (cause) =>
                    new ReplayBrokerFailure({ message: 'Latency stress could not advance the test source', cause }),
                ),
              ),
          }
        : null,
      config,
      strategy: strategyRuntime,
      broker: {
        ...broker,
        read: {
          ...broker.read,
          assetBySymbol: wrapAssetBySymbol(broker.read.assetBySymbol),
          projection: {
            ...broker.read.projection,
            fresh: {
              ...broker.read.projection.fresh,
              assetBySymbol: wrapAssetBySymbol(broker.read.projection.fresh.assetBySymbol),
            },
            reconciliationSnapshot: Ref.get(stallReconciliation).pipe(
              Effect.flatMap((stall) =>
                stall
                  ? Effect.never.pipe(Effect.onInterrupt(() => Ref.set(interrupted, true)))
                  : broker.read.projection.reconciliationSnapshot,
              ),
            ),
          },
        },
      },
      source,
      cursor: Effect.sync(() =>
        scenario === 'missing-benchmark'
          ? {
              ...cursor,
              projection: {
                ...cursor.projection,
                bars: new Map([...cursor.projection.bars].filter(([symbol]) => symbol !== 'SPY')),
                features: new Map([...cursor.projection.features].filter(([symbol]) => symbol !== 'SPY')),
              },
            }
          : scenario === 'missing-candidate'
            ? {
                ...cursor,
                projection: {
                  ...cursor.projection,
                  bars: new Map(
                    [...cursor.projection.bars].filter(
                      ([symbol]) => !eligibleEntrySymbols.some((candidate) => candidate === symbol),
                    ),
                  ),
                },
              }
            : scenario === 'fallback' && (cursor.lastArrival?.availableAtMs ?? 0) >= closeAtMs
              ? { ...cursor, projection: { ...cursor.projection, quoteHistory: new Map() } }
              : cursor,
      ),
      clock,
      currentUtcInstant: Effect.gen(function* () {
        if (restingDayLifecycle) {
          if (timing === undefined) yield* advanceMarketTo((yield* Clock.currentTimeMillis) + 1)
          else yield* providerClock.adjust(1)
        }
        if (scenario === 'reconciliation-idle-recovery') yield* advanceMarketTo((yield* Clock.currentTimeMillis) + 1)
        if (scenario === 'measured-submit-expired-reentry' && !shared.expiredStartedSubmit) {
          const started = yield* sql`SELECT intent_id FROM intents WHERE state = 'IO_STARTED' LIMIT 1`
          if (started.length > 0) {
            shared.expiredStartedSubmit = true
            yield* providerClock.adjust(11_000)
          }
        }
        return yield* timing?.currentUtcInstant ?? currentUtcInstant
      }),
      recordPass: (pass: Parameters<import('../../app').RecordAutonomousCyclePass>[0]) =>
        Ref.update(passes, (values) => [...values, pass]),
      pollIntervalMs: scenario === 'no-trade-finalization' ? 30_000 : 1000,
      reconciliationIntervalMs:
        scenario === 'no-trade-finalization' || protectionCaptureExpiry
          ? 30_000
          : measured
            ? config.operationTimeoutMs
            : 1000,
      reconciliationPassTimeoutMs:
        scenario === 'no-trade-finalization' || protectionCaptureExpiry
          ? 30_000
          : sessionCloseLifecycle
            ? 1000
            : config.operationTimeoutMs,
    }

    const mutations = yield* MutationStore
    const protectedRaceMutations: typeof mutations = {
      ...mutations,
      beginSubmit: (intentId, requestHash, delayMs, observedAt, closeOnly, protection) =>
        protection === undefined
          ? mutations.beginSubmit(intentId, requestHash, delayMs, observedAt, closeOnly)
          : mutations
              .beginSubmit(intentId, requestHash, delayMs, observedAt, closeOnly, {
                ...protection,
                bind: protection.bind.pipe(Effect.andThen(recordRacingNotification)),
              })
              .pipe(
                Effect.tapError(() =>
                  sql`SELECT
                  EXISTS(SELECT 1 FROM intents WHERE intent_id = ${intentId}) AS intent,
                  EXISTS(SELECT 1 FROM autonomous_cycle_paper_closures
                    WHERE document #>> '{document,orderedIntentIds,0}' = ${intentId}) AS closure,
                  EXISTS(SELECT 1 FROM mutation_events WHERE intent_id = ${intentId}) AS start`.pipe(
                    Effect.orDie,
                    Effect.tap((rows) =>
                      Effect.sync(() => {
                        expect(rows).toEqual([{ intent: false, closure: false, start: false }])
                        shared.protectedCloseRollbackVerified = true
                      }),
                    ),
                  ),
                ),
              ),
    }
    const captureRaceMutations: typeof mutations = {
      ...mutations,
      beginSubmit: (...args) =>
        mutations
          .beginSubmit(...args)
          .pipe(
            Effect.tap((receipt) =>
              args[5] !== undefined && receipt.started
                ? Ref.get(raceCapture).pipe(Effect.flatMap((capture) => capture ?? Effect.void))
                : Effect.void,
            ),
          ),
    }
    const expiryMutations: typeof mutations = {
      ...mutations,
      beginSubmit: (...args) =>
        Effect.gen(function* () {
          if (!shared.expiredApprovedIntent) {
            shared.expiredApprovedIntent = true
            return yield* new MutationStoreError({
              operation: 'begin-submit',
              failure: 'invariant',
              message: 'synthetic no-I/O reservation failure',
            })
          }
          return yield* mutations.beginSubmit(...args)
        }),
    }

    const createRuntime = makeReplayExecutionRuntime(runtimeInput).pipe(
      Effect.provideService(
        MutationStore,
        untouchedExpiry
          ? expiryMutations
          : protectionAdmissionRace
            ? protectedRaceMutations
            : protectionCaptureRace
              ? captureRaceMutations
              : mutations,
      ),
      Effect.provideService(JevClient, timing?.clients.jev ?? provider),
      (operation) => (timing === undefined ? operation : timing.run(operation)),
      Effect.map((engine) => ({
        ...engine,
        advance:
          timing === undefined
            ? engine.advance
            : timing.run(engine.advance).pipe(Effect.provideService(OperationDeadlineClock, providerClock)),
        reconcile:
          timing === undefined
            ? engine.reconcile
            : timing.run(engine.reconcile).pipe(Effect.provideService(OperationDeadlineClock, providerClock)),
      })),
    )
    const runtime = yield* createRuntime

    const expectConsumedEntryWindowWait = (
      advance: typeof runtime.advance,
      terminalState: 'COMPLETED' | 'NO_TRADE' | 'BLOCKED',
    ) =>
      Effect.gen(function* () {
        const previous = yield* sql`SELECT * FROM autonomous_cycles WHERE account_id=${accountId} ORDER BY created_at`
        const waiting = yield* advance
        const availableAt = utcInstantFromEpochMillis(initialAtMs + 60_000)
        expect(waiting.observation).toMatchObject({
          result: 'SUCCESS',
          outcome: 'ALREADY_TERMINAL',
          readiness: { reason: DecisionReadinessReason.SignalWindowObserved, availableAt },
        })
        expect(waiting.result).toMatchObject({ outcome: 'ALREADY_TERMINAL', cycle: { state: terminalState } })
        expect(waiting.nextWakeAt).toBe(availableAt)
        expect(yield* sql`SELECT * FROM autonomous_cycles WHERE account_id=${accountId} ORDER BY created_at`).toEqual(
          previous,
        )
      })

    const expectNoUnusedEntryExpiry = Effect.gen(function* () {
      expect(
        yield* sql`SELECT count(*)::int AS count FROM autonomous_cycles
          WHERE account_id=${accountId} AND terminal_reason=${CycleTerminalReason.UnusedEntryExpired}`,
      ).toEqual([{ count: 0 }])
    })

    return {
      flags,
      prepared,
      sql,
      initialMs,
      clock,
      getCursor,
      advanceCursorArrivals,
      advanceMarketTo,
      provider,
      timing,
      broker,
      passes,
      stallReconciliation,
      interrupted,
      injectProtectionTransmissionRace,
      raceCapture,
      runtimeInput,
      mutations,
      createRuntime,
      runtime,
      verifyMeasuredEntryStages,
      expectConsumedEntryWindowWait,
      expectNoUnusedEntryExpiry,
    }
  })

export type RuntimeScenarioContext = Effect.Success<ReturnType<typeof makeRuntimeScenarioContext>>

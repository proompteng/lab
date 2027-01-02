import { formatRecordedEntryFeatureFlags, resolveBaynFeatureFlagsOverride } from '../feature-flags/catalog'
import { entryProviderFixture } from '../jev/entry-inference.test-support'
import { expect, setDefaultTimeout, test } from 'bun:test'
import { PgClient } from '@effect/sql-pg'
import type { Statement } from 'effect/sql/Statement'
import { Cause, Clock, Effect, Exit, Layer, Logger, Option, References, Result, Schema, Tracer } from 'effect'
import { TestClock } from 'effect/testing'
import { makeSimulatedExecutionClock } from '../intraday-replay/clock'
import { makeReplayAdmissionClock } from '../intraday-replay/admission-clock'
import { currentUtcInstant, utcInstantFromEpochMillis } from '../time'
import {
  AssetClass,
  AssetExchange,
  BrokerRead,
  OrderClass,
  OrderCollection,
  OrderSide as BrokerOrderSide,
  OrderStatus as BrokerOrderStatus,
  OrderType as BrokerOrderType,
  PositionSide,
  TimeInForce as BrokerTimeInForce,
  type BrokerReadShape,
} from '../broker/alpaca/model'
import { BrokerEnvironment } from '../broker/identity'
import { orderObservation, sourceTimestamp } from '../broker/observations'
import { microsToAlpacaDecimal } from '../broker/alpaca/replace-order'
import { projectBrokerTradeUpdate } from '../broker/trade-update-projection'
import { quantityToDecimal } from '../quantity'
import { makeBrokerEventInterpreter } from './execution-store/broker-events'
import { readIntentBindings } from './intent-bindings'
import { MutationOperation, unknownOutcome, type SubmitReceipt } from '../broker/alpaca-mutations/model'
import { orderRequestBody } from '../broker/alpaca-mutations/decisions'
import { ExecutionFailure, recover } from '../execution/coordinator'
import { defaultSubmitLeaseDurationMs } from '../execution/coordinator-decisions'
import { MutationEventType, MutationStore, MutationStoreError } from '../execution/mutations/model'
import { makeMutationEventPostgres } from '../execution/mutations/postgres/events'
import { makeMutationStartPostgres } from '../execution/mutations/postgres/start'
import { SubmissionDenialReason } from '../execution/submission-denial'
import { CycleStore } from '../cycle/store/model'
import { compareCodePoint } from '../compare'
import {
  Authority,
  IntentState,
  OrderSide,
  OrderStatus,
  OrderType,
  TerminalOutcome,
  TimeInForce,
  type Intent,
} from '../execution/contracts'
import { matchesProtectionCloseBook } from '../execution/protection-close-basis'
import { readProtectionRelease } from '../execution/protection-release'
import { canonicalHashV1Result } from '../hash'
import { JevClient } from '../jev/client'
import { JevPositionStore, JevPurpose } from '../jev/portfolio'
import { clientOrderIdForIntentId, IntentStore } from '../execution/intents/domain'
import { WriterFence, WriterFenceError } from '../execution/writer-fence'
import { IntentStoreLive } from '../execution/intents/postgres'
import { reconciledStateHash } from '../reconciliation/broker-model'
import { prepareProtectionClosingExecutionCycleDecision } from '../observe-composition/decision-builder'
import type { ExecutionDecisionDocument } from '../shadow-decision-contract'
import { ExecutionCycleClosureStore, makeExecutionCycleClosure } from './execution-cycle-closure'
import { ExecutionCycleClosureStoreLive } from './execution-cycle-closure-postgres'
import type { IntradayMarketDataService } from '../market-data/intraday/model'
import { nativeJevInference } from '../jev/native.test-support'
import { evaluateJevObservation, evaluateJevPositionManagement } from '../jev/runtime'
import { JevExitReason, jevProfitTargetLimitFloors } from '../jev/exit'
import { decodeJevProtocol, jevBehaviorHash, defaultJevProtocolDocument } from '../jev/protocol'
import { makeStrategyProtocolHashResult } from '../contracts'
import { makeIntradayMomentumTestSnapshot } from '../strategy/intraday-momentum/test-support'
import { shortEntryBrokerReads } from '../testing/entry-broker-reads.test-support'
import { fixtureStreamingReference, streamingFixtureFromRaw } from '../testing/streaming-market-fixture'
import { valkeyFixture } from '../testing/valkey-fixture'
import { BrokerObservationClaimStatus, makeBrokerObservationStore } from './broker-observations'
import {
  buildReleaseEntry,
  closeMarketData,
  withReleaseProviders,
  releaseDispatcher,
} from './protection-release-dispatch.test-support'
import { createUnprojectedCloseMetadata } from './close-metadata.test-support'
import { verifyJevPortfolioSources } from './jev-position-postgres'
import { probePendingProtectionRelease } from '../composition/broker-observation-runtime'
import { makeBaynBrokerObservations } from '../restate/restate-broker-observations'
import type { ObjectContext } from '@restatedev/restate-sdk'
import {
  readCurrentProtectionClose,
  readPendingProtectionReleaseCycleId,
  readProtectionReleaseBasis,
  readProtectionReleaseReference,
  readProtectionReleaseReferenceByClaim,
  readProtectionSubmit,
  recordProtectionReleaseProof,
  withCurrentProtectionReleaseProof,
} from './protection-release'
import {
  describeNativeJevPostgres,
  replayAccountId,
  fixture,
  retainedRuntime,
  atObservation,
  nativeInput,
  seedManagedPosition,
} from './jev-native-postgres.test-support'

setDefaultTimeout(30_000)

describeNativeJevPostgres((postgres) => {
  test('native broker terms persist only when they match the immutable pre-entry strategy plan', async () => {
    await postgres.runtime.runPromise(
      Effect.gen(function* () {
        const { portfolio } = yield* seedManagedPosition({ nativeProtection: 'strategy' })
        const sql = yield* PgClient.PgClient
        const [row] = yield* sql<{
          protection: { stopPriceMicros: string; profitLimitPriceMicros: string }
        }>`SELECT protection FROM intents WHERE intent_id = ${portfolio.entryIntentIds[0]}`
        expect(row?.protection.stopPriceMicros).toBe(portfolio.exitPolicy.plans['AAPL']?.levels.stopPriceMicros)
        expect(row?.protection.profitLimitPriceMicros).toBe(
          portfolio.exitPolicy.plans['AAPL']?.levels.profitLimitPriceMicros,
        )
      }),
    )
  })

  test('a one-micro substitution of the strategy stop is rejected at durable intent insertion', async () => {
    await postgres.runtime.runPromise(
      Effect.gen(function* () {
        const attempted = yield* seedManagedPosition({ nativeProtection: 'tampered' }).pipe(Effect.exit)
        if (Exit.isSuccess(attempted)) throw new Error('Tampered strategy stop was accepted')
        expect(Cause.pretty(attempted.cause)).toContain(
          'native protection must bind the immutable pre-entry strategy plan',
        )
      }),
    )
  })

  test.each([
    { reason: JevExitReason.ProfitTarget, delayMs: 0, measuredSql: false },
    { reason: JevExitReason.ProfitTarget, delayMs: 0, measuredSql: false, observedRanking: true },
    { reason: JevExitReason.ProtectiveStop, delayMs: 0, measuredSql: false },
    { reason: JevExitReason.MaximumHold, delayMs: 0, measuredSql: false },
    { reason: JevExitReason.MaximumHold, delayMs: 0, measuredSql: false, sibling: 'pending release' },
    { reason: JevExitReason.MaximumHold, delayMs: 0, measuredSql: false, sibling: 'at hard deadline' },
    { reason: JevExitReason.MaximumHold, delayMs: 0, measuredSql: false, sibling: 'reanchoring' },
    { reason: JevExitReason.ProtectiveStop, delayMs: 0, measuredSql: false, sibling: 'pending release' },
    { reason: JevExitReason.ProfitTarget, delayMs: 500, measuredSql: false },
    { reason: JevExitReason.ProfitTarget, delayMs: 15_000, measuredSql: false },
    { reason: JevExitReason.ProfitTarget, delayMs: 50, measuredSql: true },
    { reason: JevExitReason.ProfitTarget, delayMs: 15_000, measuredSql: true },
  ])(
    'protection cancellation retains its original cause through durable recovery: %j',
    async ({ reason, delayMs, measuredSql, sibling, observedRanking }) => {
      await postgres.runtime.runPromise(
        Effect.gen(function* () {
          const entryFeatureFlags = observedRanking
            ? formatRecordedEntryFeatureFlags(resolveBaynFeatureFlagsOverride({ xenonObservedRanking: true }))
            : undefined
          const { portfolio, managed } = yield* seedManagedPosition({
            nativeProtection: 'strategy',
            ...(entryFeatureFlags === undefined ? {} : { entryFeatureFlags }),
            ...(reason === JevExitReason.MaximumHold
              ? { heldMinutes: sibling === 'at hard deadline' ? 45 : 44.5 }
              : {}),
          })
          const cycle = Option.getOrThrow(yield* (yield* CycleStore).read(nativeInput.cycleId))
          const input = {
            cycle,
            entryDecisionHash: portfolio.entryDecisionHash,
            authorityGenerationHash: nativeInput.authorityGenerationHash,
            protocol: fixture.protocol,
            calendar: managed.snapshot.manifest.calendar,
            brokerState: portfolio.brokerState,
            marketData: {
              check: Effect.void,
              verifyReference: fixtureStreamingReference,
              loadSnapshot: (query: Parameters<IntradayMarketDataService['loadSnapshot']>[0]) =>
                Effect.succeed(
                  streamingFixtureFromRaw(
                    makeIntradayMomentumTestSnapshot(
                      fixture.protocol,
                      { ...query, archiveWatermarks: [] },
                      { AAPL: reason === JevExitReason.ProfitTarget ? 0.08 : -0.02 },
                    ),
                    query,
                  ).snapshot,
                ),
            },
          }
          const management = yield* evaluateJevPositionManagement(input)
          if (management._tag !== 'Exit') throw new Error('Expected verified exit trigger')
          expect(management.target.reason).toBe(reason)
          const intentId = portfolio.entryIntentIds[0]
          const levels = portfolio.exitPolicy.plans['AAPL']?.levels
          if (intentId === undefined || levels === undefined) throw new Error('Expected immutable protection')
          const sql = yield* PgClient.PgClient
          const eventId = '7'.repeat(64)
          const brokerOrderId = 'protective-child'
          const observedAt = management.target.observedAt
          const providerUpdatedAt = Result.getOrThrow(sourceTimestamp(observedAt))
          yield* sql.withTransaction(
            Effect.gen(function* () {
              yield* sql`INSERT INTO broker_events(event_id,schema_version,content_hash,event_kind,broker,account_id,
          source_event_id,source_sequence,occurred_at,observed_at)
          VALUES(${eventId},'bayn.paper-broker-event.v1',${eventId},'ORDER','ALPACA',${replayAccountId},
            ${`order:${brokerOrderId}:${providerUpdatedAt}`},100,${observedAt},${observedAt})`
              yield* sql`INSERT INTO orders(event_id,account_id,schema_version,broker_order_id,client_order_id,intent_id,
          symbol,side,order_type,time_in_force,quantity_atoms,filled_quantity_atoms,limit_price_micros,stop_price_micros,status,
          broker_updated_at)
          VALUES(${eventId},${replayAccountId},'bayn.order.v3',${brokerOrderId},'protective-child-client',${intentId},
            'AAPL','SELL','STOP_LIMIT','DAY',5000000000,0,${levels.stopLimitPriceMicros},${levels.stopPriceMicros},'NEW',
            ${providerUpdatedAt})`
            }),
          )
          const store = yield* IntentStore
          if (sibling !== undefined) {
            const fence = yield* WriterFence
            const position = portfolio.brokerState.positions[0]
            if (position === undefined) throw new Error('Expected protected position')
            yield* fence.transaction(
              Effect.gen(function* () {
                yield* sql`CREATE TEMP TABLE autonomous_cycles ON COMMIT DROP AS SELECT * FROM public.autonomous_cycles`
                yield* sql`CREATE TEMP TABLE intents ON COMMIT DROP AS SELECT * FROM public.intents`
                yield* sql`CREATE TEMP TABLE native_protection_cancel_commands
                  (LIKE public.native_protection_cancel_commands INCLUDING DEFAULTS) ON COMMIT DROP`
                const siblingId = '9'.repeat(64)
                yield* sql`CREATE TEMP TABLE sibling ON COMMIT DROP AS SELECT * FROM intents WHERE intent_id=${intentId}`
                yield* sql`UPDATE sibling SET intent_id=${siblingId},cycle_id=${siblingId},symbol='SMH'`
                yield* sql`INSERT INTO intents SELECT * FROM sibling`
                yield* sql`UPDATE autonomous_cycles SET cycle_id=${siblingId} WHERE cycle_id=${nativeInput.cycleId}`
                yield* sql`INSERT INTO autonomous_cycles SELECT * FROM public.autonomous_cycles`
                yield* sql`INSERT INTO native_protection_cancel_commands(intent_id,account_id,broker_order_id,requested_at,reanchor)
                  VALUES (${siblingId},${replayAccountId},'smh-child',${observedAt},${sibling === 'reanchoring'})`
                const admit = (quantityAtoms: string, trigger: JevExitReason = reason) => {
                  const entry = portfolio.brokerState.orders[0]
                  if (entry === undefined) throw new Error('Expected entry order')
                  const partialSell = {
                    ...entry,
                    symbol: 'SMH',
                    brokerOrderId: 'smh-close',
                    clientOrderId: 'smh-close-client',
                    intentId: '8'.repeat(64),
                    side: OrderSide.Sell,
                    quantityAtoms: '2000000000',
                    filledQuantityAtoms: '1000000000',
                    status: OrderStatus.PartiallyFilled,
                  }
                  const book = {
                    ...portfolio.brokerState,
                    orders:
                      quantityAtoms === '1000000000'
                        ? [...portfolio.brokerState.orders, partialSell]
                        : portfolio.brokerState.orders,
                    positions: [
                      position,
                      { ...position, symbol: 'SMH', quantityAtoms },
                      { ...position, symbol: 'QQQ' },
                    ],
                  }
                  const hash = Result.getOrThrow(reconciledStateHash(book))
                  const reconciliation = { ...book.reconciliation, expectedHash: hash, observedHash: hash }
                  return store.beginProtectionCancel(intentId, brokerOrderId, observedAt, {
                    ...management.target,
                    reason: trigger,
                    evidence: {
                      ...management.target.evidence,
                      portfolio: {
                        ...portfolio,
                        concurrentDisjointPositions: true,
                        brokerState: { ...book, reconciliation },
                      },
                    },
                  })
                }
                if (sibling === 'at hard deadline') expect(management.target.evidence.maximumHoldExitAt).toBeUndefined()
                if (reason === JevExitReason.ProtectiveStop || sibling !== 'pending release') {
                  expect((yield* admit(position.quantityAtoms))._tag).toBe('New')
                  return
                }
                // Scheduled releases serialize strictly per symbol: a pending release on distinct symbol SMH
                // never blocks AAPL, whereas a second active release command on AAPL itself is rejected.
                const sameSymbolId = '8'.repeat(64)
                yield* sql`CREATE TEMP TABLE same_symbol ON COMMIT DROP AS SELECT * FROM intents WHERE intent_id=${intentId}`
                yield* sql`UPDATE same_symbol SET intent_id=${sameSymbolId},cycle_id=${sameSymbolId},symbol='AAPL'`
                yield* sql`INSERT INTO intents SELECT * FROM same_symbol`
                yield* sql`INSERT INTO autonomous_cycles SELECT * FROM public.autonomous_cycles WHERE cycle_id=${nativeInput.cycleId}`
                yield* sql`UPDATE autonomous_cycles SET cycle_id=${sameSymbolId}
                  WHERE ctid = (SELECT ctid FROM autonomous_cycles WHERE cycle_id=${nativeInput.cycleId} LIMIT 1)`
                yield* sql`INSERT INTO native_protection_cancel_commands(intent_id,account_id,broker_order_id,requested_at,reanchor)
                  VALUES (${sameSymbolId},${replayAccountId},'aapl-sibling-child',${observedAt},false)`
                expect((yield* admit(position.quantityAtoms))._tag).toBe('NotEligible')
                expect((yield* admit('1000000000'))._tag).toBe('NotEligible')
                expect((yield* admit('1000000000', JevExitReason.XenonPhaseClose))._tag).toBe('NotEligible')
                expect((yield* admit('-1000000000', JevExitReason.XenonRebalance))._tag).toBe('NotEligible')
                expect(yield* sql`SELECT count(*)::int AS n FROM native_protection_cancel_commands`).toEqual([{ n: 2 }])
                // Clearing the same-symbol pending command while keeping distinct-symbol SMH pending admits AAPL.
                yield* sql`DELETE FROM native_protection_cancel_commands WHERE intent_id=${sameSymbolId}`
                expect((yield* admit(position.quantityAtoms))._tag).toBe('New')
                expect((yield* admit(position.quantityAtoms))._tag).toBe('PendingUnknown')
              }),
            )
            return
          }
          if (delayMs > 0) {
            const fence = yield* WriterFence
            const simulation = measuredSql
              ? yield* makeSimulatedExecutionClock(
                  'e'.repeat(64),
                  'e'.repeat(64),
                  yield* TestClock.withLive(Clock.clockWith(Effect.succeed)),
                )
              : undefined
            const delayedStore = yield* IntentStore.pipe(
              Effect.provide(
                IntentStoreLive.pipe(
                  Layer.provide(
                    Layer.succeed(WriterFence, {
                      check: fence.check,
                      transaction: (effect, finalize) =>
                        fence.transaction(
                          Effect.gen(function* () {
                            if (measuredSql) {
                              if (delayMs >= fixture.protocol.maximumQuoteAgeMs)
                                yield* sql`UPDATE simulated_execution_clocks
                                SET measured_observed_at=${new Date(Date.parse(management.target.commitDeadlineAt) - 50).toISOString()},
                                  measured_at=clock_timestamp() WHERE account_id=${replayAccountId}`
                              const marketAt = yield* Clock.currentTimeMillis
                              yield* sql`SELECT pg_sleep(${delayMs >= fixture.protocol.maximumQuoteAgeMs ? 0.08 : delayMs / 1000})`
                              expect(yield* Clock.currentTimeMillis).toBe(marketAt)
                            } else {
                              yield* TestClock.adjust(delayMs)
                              yield* sql`UPDATE simulated_execution_clocks
                              SET observed_at=${yield* currentUtcInstant}::timestamptz WHERE account_id=${replayAccountId}`
                            }
                          }).pipe(
                            Effect.mapError(
                              (cause) =>
                                new WriterFenceError({
                                  failure: 'unavailable',
                                  operation: 'transaction',
                                  message: 'Fixture clock preparation failed',
                                  cause,
                                }),
                            ),
                            Effect.andThen(effect),
                          ),
                          finalize,
                        ),
                    }),
                  ),
                  Layer.provide(Layer.succeed(PgClient.PgClient, sql)),
                  Layer.fresh,
                ),
              ),
            )
            const admitted = yield* simulation === undefined
              ? delayedStore.beginProtectionCancel(intentId, brokerOrderId, observedAt, management.target)
              : simulation.measure(
                  Effect.gen(function* () {
                    const replay = yield* makeReplayAdmissionClock(simulation)
                    const admitted = yield* replay
                      .intents(delayedStore)
                      .beginProtectionCancel(intentId, brokerOrderId, observedAt, management.target)
                    if (admitted._tag !== 'New') return admitted
                    const responseAt = yield* currentUtcInstant
                    expect(Date.parse(admitted.command.requestedAt)).toBeGreaterThanOrEqual(Date.parse(observedAt) + 50)
                    expect(Date.parse(responseAt)).toBeGreaterThanOrEqual(Date.parse(admitted.command.requestedAt))
                    expect(
                      yield* sql`SELECT requested_at=${admitted.command.requestedAt}::timestamptz AS exact,
                      requested_at=date_trunc('milliseconds',requested_at) AS milliseconds
                      FROM native_protection_cancel_commands WHERE intent_id=${intentId}`,
                    ).toEqual([{ exact: true, milliseconds: true }])
                    const receipt = {
                      brokerOrderId,
                      requestHash: Result.getOrThrow(
                        canonicalHashV1Result({ operation: MutationOperation.Cancel, brokerOrderId }),
                      ),
                      evidence: {
                        requestId: 'measured-native-protection-cancel',
                        status: 204,
                        contentHash: Result.getOrThrow(canonicalHashV1Result(null)),
                        observedAt: responseAt,
                      },
                    }
                    expect((yield* store.recordProtectionCancelAccepted(admitted.command, receipt))._tag).toBe(
                      'Accepted',
                    )
                    expect((yield* store.recordProtectionCancelAccepted(admitted.command, receipt))._tag).toBe(
                      'Accepted',
                    )
                    return admitted
                  }),
                )
            if (delayMs >= fixture.protocol.maximumQuoteAgeMs) {
              expect(admitted._tag).toBe('NotEligible')
              expect(yield* sql`SELECT count(*)::int AS count FROM native_protection_cancel_commands`).toEqual([
                { count: 0 },
              ])
            } else {
              expect(admitted._tag).toBe('New')
              if (admitted._tag !== 'New') throw new Error('Expected delayed native cancellation admission')
              if (!measuredSql)
                expect(admitted.command.requestedAt).toBe(new Date(Date.parse(observedAt) + delayMs).toISOString())
              expect(
                yield* sql`SELECT exit_target FROM native_protection_cancel_commands WHERE intent_id = ${intentId}`,
              ).toEqual([{ exit_target: management.target }])
              expect(
                (yield* store.beginProtectionCancel(intentId, brokerOrderId, observedAt, management.target))._tag,
              ).toBe(measuredSql ? 'Accepted' : 'PendingUnknown')
              expect(yield* sql`SELECT count(*)::int AS count FROM native_protection_cancel_commands`).toEqual([
                { count: 1 },
              ])
            }
            return
          }
          expect(
            (yield* store.beginProtectionCancel(intentId, brokerOrderId, observedAt, {
              ...management.target,
              entryDecisionHash: '9'.repeat(64),
            }))._tag,
          ).toBe('NotEligible')
          const recorded = management.target.evidence.portfolio
          if (recorded.purpose !== JevPurpose.Manage) throw new Error('Expected managed exit portfolio')
          expect(recorded.entryFeatureFlags).toEqual(entryFeatureFlags)
          const { entryFeatureFlags: _removed, ...withoutFlags } = recorded
          const substituted = formatRecordedEntryFeatureFlags(
            resolveBaynFeatureFlagsOverride({ xenonTripleRisk: true }),
          )
          for (const invalid of [
            ...(entryFeatureFlags === undefined ? [] : [withoutFlags]),
            { ...recorded, entryFeatureFlags: substituted },
          ]) {
            const denied = yield* store.beginProtectionCancel(intentId, brokerOrderId, observedAt, {
              ...management.target,
              evidence: { ...management.target.evidence, portfolio: invalid },
            })
            expect(denied._tag).toBe('NotEligible')
          }
          const started = yield* store.beginProtectionCancel(intentId, brokerOrderId, observedAt, management.target)
          expect(started._tag).toBe('New')
          if (started._tag !== 'New') throw new Error('Expected a new native protection cancellation command')
          if (reason === JevExitReason.MaximumHold) {
            expect(management.target.evidence.maximumHoldExitAt).toBe(observedAt)
            expect(
              yield* sql`SELECT exit_target FROM native_protection_cancel_commands WHERE intent_id = ${intentId}`,
            ).toEqual([{ exit_target: management.target }])
          }
          const pendingBeforeFreshObservation = yield* store.beginProtectionCancel(
            intentId,
            brokerOrderId,
            observedAt,
            management.target,
          )
          expect(pendingBeforeFreshObservation._tag).toBe('PendingUnknown')
          const pendingBeforeFiveSecondWindowExpires = yield* store.beginProtectionCancel(
            intentId,
            brokerOrderId,
            new Date(Date.parse(observedAt) + 1_000).toISOString(),
            management.target,
          )
          expect(pendingBeforeFiveSecondWindowExpires._tag).toBe('PendingUnknown')
          const [{ pendingCommandCount }] = yield* Schema.decodeUnknownEffect(
            Schema.Tuple([Schema.Struct({ pendingCommandCount: Schema.Number })]),
          )(
            yield* sql`SELECT count(*)::int AS "pendingCommandCount"
              FROM native_protection_cancel_commands
              WHERE intent_id = ${intentId} AND broker_order_id = ${brokerOrderId}`,
          )
          expect(pendingCommandCount).toBe(1)

          const requestHash = Result.getOrThrow(
            canonicalHashV1Result({ operation: MutationOperation.Cancel, brokerOrderId }),
          )
          const contentHash = Result.getOrThrow(canonicalHashV1Result(null))
          const validReceipt = {
            requestHash,
            brokerOrderId,
            evidence: {
              requestId: 'native-protection-cancel-receipt',
              status: 204,
              contentHash,
              observedAt,
            },
          }
          const invalidReceipts = [
            ['broker order', { ...validReceipt, brokerOrderId: 'different-protective-order' }],
            ['request hash', { ...validReceipt, requestHash: '0'.repeat(64) }],
            ['status', { ...validReceipt, evidence: { ...validReceipt.evidence, status: 200 } }],
            [
              'observed time',
              {
                ...validReceipt,
                evidence: {
                  ...validReceipt.evidence,
                  observedAt: new Date(Date.parse(observedAt) - 1_000).toISOString(),
                },
              },
            ],
          ] as const
          for (const [label, invalidReceipt] of invalidReceipts) {
            const attempted = yield* store
              .recordProtectionCancelAccepted(started.command, invalidReceipt)
              .pipe(Effect.exit)
            if (Exit.isSuccess(attempted)) throw new Error(`Invalid ${label} receipt was accepted`)
            expect(Cause.pretty(attempted.cause)).toContain('native protection cancel')
          }
          const accepted = yield* store.recordProtectionCancelAccepted(started.command, validReceipt)
          expect(accepted._tag).toBe('Accepted')
          const duplicate = yield* store.recordProtectionCancelAccepted(started.command, validReceipt)
          expect(duplicate._tag).toBe('Accepted')
          const conflicting = yield* store
            .recordProtectionCancelAccepted(started.command, {
              ...validReceipt,
              evidence: { ...validReceipt.evidence, requestId: 'conflicting-native-protection-cancel-receipt' },
            })
            .pipe(Effect.exit)
          if (Exit.isSuccess(conflicting)) throw new Error('Conflicting native protection receipt was accepted')
          expect(Cause.pretty(conflicting.cause)).toContain('conflicts')
          expect(
            Result.isFailure(
              yield* sql`UPDATE native_protection_cancel_receipts
                SET request_id = 'mutated-native-protection-cancel-receipt'
                WHERE intent_id = ${intentId} AND broker_order_id = ${brokerOrderId}`.pipe(Effect.result),
            ),
          ).toBe(true)
          expect(
            Result.isFailure(
              yield* sql`DELETE FROM native_protection_cancel_receipts
                WHERE intent_id = ${intentId} AND broker_order_id = ${brokerOrderId}`.pipe(Effect.result),
            ),
          ).toBe(true)
          expect(
            (yield* store.beginProtectionCancel(intentId, brokerOrderId, observedAt, management.target))._tag,
          ).toBe('Accepted')
          const [{ count }] = yield* Schema.decodeUnknownEffect(
            Schema.Tuple([Schema.Struct({ count: Schema.Number })]),
          )(
            yield* sql`SELECT count(*)::int AS count FROM native_protection_cancel_commands WHERE exit_target = ${JSON.stringify(management.target)}::jsonb`,
          )
          expect(count).toBe(1)
          const [{ receiptCount }] = yield* Schema.decodeUnknownEffect(
            Schema.Tuple([Schema.Struct({ receiptCount: Schema.Number })]),
          )(
            yield* sql`SELECT count(*)::int AS "receiptCount"
              FROM native_protection_cancel_receipts
              WHERE intent_id = ${intentId} AND broker_order_id = ${brokerOrderId}`,
          )
          expect(receiptCount).toBe(1)
          const sameCut = yield* (yield* JevPositionStore).read({
            cycleId: cycle.identity.cycleId,
            entryDecisionHash: portfolio.entryDecisionHash,
            brokerState: portfolio.brokerState,
          })
          const originalPortfolio = management.target.evidence.portfolio
          if (originalPortfolio.purpose !== JevPurpose.Manage) throw new Error('Expected original held-position proof')
          expect(sameCut).toEqual(originalPortfolio)
          expect(sameCut.exitRequestedAt).toBeNull()
          yield* verifyJevPortfolioSources(sql, cycle.identity.cycleId, originalPortfolio)
          const refreshedAt = new Date(Date.parse(observedAt) + 1).toISOString()
          yield* TestClock.setTime(Date.parse(refreshedAt))
          const freshMaterial = {
            ...portfolio.brokerState,
            account: { ...portfolio.brokerState.account, observedAt: refreshedAt },
            positions: portfolio.brokerState.positions.map((position) => ({ ...position, observedAt: refreshedAt })),
            orders: portfolio.brokerState.orders.map((order) => ({ ...order, observedAt: refreshedAt })),
            positionsObservedAt: refreshedAt,
            ordersObservedAt: refreshedAt,
          }
          const freshHash = Result.getOrThrow(reconciledStateHash(freshMaterial))
          const freshReconciliation = {
            ...freshMaterial.reconciliation,
            reconciliationId: '6'.repeat(64),
            expectedHash: freshHash,
            observedHash: freshHash,
            contentHash: Result.getOrThrow(canonicalHashV1Result(freshMaterial)),
            reconciledAt: refreshedAt,
          }
          yield* sql`INSERT INTO reconciliations(reconciliation_id,schema_version,account_id,expected_hash,observed_hash,
          content_hash,status,discrepancies,reconciled_at) VALUES (${freshReconciliation.reconciliationId},
          ${freshReconciliation.schemaVersion},${replayAccountId},${freshHash},${freshHash},
          ${freshReconciliation.contentHash},'EXACT','[]'::jsonb,${refreshedAt})`
          const freshState = { ...freshMaterial, reconciliation: freshReconciliation }
          const recovered = yield* (yield* JevPositionStore).read({
            cycleId: cycle.identity.cycleId,
            entryDecisionHash: portfolio.entryDecisionHash,
            brokerState: freshState,
          })
          expect(recovered.exitRequestedAt).toBe(observedAt)
          expect(recovered.profitExitRequested).toBe(reason === JevExitReason.ProfitTarget)
          const resumed = yield* evaluateJevPositionManagement({ ...input, brokerState: freshState })
          if (resumed._tag !== 'Exit') throw new Error('Expected durable exit recovery')
          expect(resumed.target.reason).toBe(JevExitReason.ProtectionReleased)
          const floors = Result.getOrThrow(
            jevProfitTargetLimitFloors(resumed.target, observedAt, [
              { symbol: 'AAPL', referencePriceMicros: String(BigInt(levels.profitLimitPriceMicros) - 10_000n) },
            ]),
          )
          expect(floors).toEqual(
            reason === JevExitReason.ProfitTarget ? { AAPL: BigInt(levels.profitLimitPriceMicros) } : {},
          )
        }).pipe(atObservation),
      )
    },
  )

  test('close intent classification is restricted to the persisted intent and its owning cycle', async () => {
    await postgres.runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        const store = yield* ExecutionCycleClosureStore
        yield* sql.withTransaction(
          Effect.gen(function* () {
            yield* sql`CREATE TEMP TABLE intents (intent_id text PRIMARY KEY, cycle_id text NOT NULL) ON COMMIT DROP`
            yield* sql`CREATE TEMP TABLE autonomous_cycle_paper_closures
              (cycle_id text PRIMARY KEY, document jsonb NOT NULL) ON COMMIT DROP`
            yield* sql`CREATE TEMP TABLE autonomous_cycle_paper_close_replans
              (cycle_id text NOT NULL, document jsonb NOT NULL, content_hash text) ON COMMIT DROP`
            yield* sql`INSERT INTO intents (intent_id, cycle_id) VALUES
              ('entry', 'active'), ('close', 'active'), ('replan', 'active'), ('unrelated', 'other')`
            yield* sql`INSERT INTO autonomous_cycle_paper_closures (cycle_id, document) VALUES
              ('active', '{"document":{"orderedIntentIds":["close"]}}'),
              ('retained', '{"document":{"orderedIntentIds":["entry","unrelated","unpersisted"]}}')`
            yield* sql`INSERT INTO autonomous_cycle_paper_close_replans (cycle_id, document) VALUES
              ('active', '{"document":{"orderedIntentIds":["replan"]}}')`

            expect(yield* store.containsIntent('entry')).toBe(false)
            expect(yield* store.containsIntent('close')).toBe(true)
            expect(yield* store.containsIntent('replan')).toBe(true)
            expect(yield* store.containsIntent('unrelated')).toBe(false)
            expect(yield* store.containsIntent('unpersisted')).toBe(false)
          }),
        )
      }),
    )
  })

  test('v3 authority history preserves strategy pairing and append-only constraints', async () => {
    await postgres.runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        const protocol = Result.getOrThrow(decodeJevProtocol(defaultJevProtocolDocument))
        const parameterHash = Result.getOrThrow(canonicalHashV1Result(protocol))
        const strategyProtocolHash = Result.getOrThrow(
          makeStrategyProtocolHashResult({
            name: 'jev',
            behaviorHash: jevBehaviorHash,
            parameterHash,
            parameterSchemaVersion: protocol.schemaVersion,
          }),
        )
        const r = fixture.portfolio.brokerState.reconciliation
        const insert = (
          strategy: string,
          generationHash: string,
          version: number,
          schemaVersion: string = protocol.schemaVersion,
        ) => sql`
        INSERT INTO authority_generations (
          generation_hash, schema_version, activation_schema_version, previous_generation_hash,
          maximum, authority_version, activation_source_revision, activation_image_repository,
          activation_image_digest, strategy_name, strategy_behavior_hash, strategy_parameter_hash,
          strategy_parameter_schema_version, strategy_protocol_hash, account_id,
          broker_identity_schema_version, broker_identity_hash, broker_provider, broker_environment,
          risk_policy_hash, proof_plan_hash, reconciliation_id, reconciliation_content_hash,
          research_plan_hash, activated_at
        ) VALUES (
          ${generationHash}, 'bayn.authority-generation-history.v1', 'bayn.paper-authority-generation.v3',
          ${nativeInput.authorityGenerationHash}, ${Authority.Execution}, ${version}, ${'3'.repeat(40)}, 'registry.example.test/lab/bayn',
          ${`sha256:${'4'.repeat(64)}`}, ${strategy}, ${jevBehaviorHash}, ${parameterHash},
          ${schemaVersion}, ${strategyProtocolHash}, ${replayAccountId},
          'bayn.broker-identity.v2', ${'8'.repeat(64)}, 'alpaca', 'sandbox', ${'9'.repeat(64)},
          ${'9'.repeat(64)}, ${r.reconciliationId}, ${r.contentHash}, ${'b'.repeat(64)}, ${fixture.observation.payload.observedAt}
        )`
        expect(Result.isFailure(yield* insert('intraday-momentum', '8'.repeat(64), 2).pipe(Effect.result))).toBe(true)
        yield* insert('jev', '9'.repeat(64), 2)
        expect(
          Result.isFailure(yield* insert('jev', '7'.repeat(64), 3, 'bayn.jev.protocol.v24').pipe(Effect.result)),
        ).toBe(true)
        yield* insert('jev', '6'.repeat(64), 3, 'bayn.intraday-alpha-policy.v4')
        expect(
          yield* sql`SELECT strategy_parameter_schema_version FROM authority_generations WHERE generation_hash = ${'6'.repeat(64)}`,
        ).toEqual([{ strategy_parameter_schema_version: 'bayn.intraday-alpha-policy.v4' }])
        expect(
          yield* sql`SELECT strategy_parameter_schema_version FROM authority_generations WHERE generation_hash = ${'9'.repeat(64)}`,
        ).toEqual([{ strategy_parameter_schema_version: protocol.schemaVersion }])
        expect(
          Result.isFailure(
            yield* sql`UPDATE authority_generations SET strategy_parameter_schema_version = 'bayn.jev.protocol.v1' WHERE generation_hash = ${'9'.repeat(64)}`.pipe(
              Effect.result,
            ),
          ),
        ).toBe(true)
        expect(yield* sql`SELECT count(*)::int AS count FROM authority_state`).toEqual([{ count: 0 }])
      }),
    )
  })

  test.each([JevExitReason.MaximumHold, JevExitReason.ProtectiveStop])(
    'deterministic %s exits do not call Jev',
    async (reason) => {
      const diagnostics: Readonly<Record<string, unknown>>[] = []
      const logger = Logger.make(({ fiber }) => {
        const annotations = fiber.getRef(References.CurrentLogAnnotations)
        if (annotations['schemaVersion'] === 'bayn.jev-protective-quote-diagnostics.v1') diagnostics.push(annotations)
      })
      await postgres.runtime.runPromise(
        Effect.gen(function* () {
          const { portfolio, managed } = yield* seedManagedPosition(
            reason === JevExitReason.MaximumHold ? { heldMinutes: fixture.protocol.maximumHoldingMinutes } : {},
          )
          const cycle = Option.getOrThrow(yield* (yield* CycleStore).read(nativeInput.cycleId))
          const target = yield* evaluateJevPositionManagement({
            cycle,
            entryDecisionHash: portfolio.entryDecisionHash,
            authorityGenerationHash: nativeInput.authorityGenerationHash,
            protocol: fixture.protocol,
            calendar: managed.snapshot.manifest.calendar,
            brokerState: portfolio.brokerState,
            marketData: {
              check: Effect.void,
              verifyReference: fixtureStreamingReference,
              loadSnapshot: (query) =>
                reason === JevExitReason.MaximumHold
                  ? Effect.die('Holding limit unexpectedly read market history')
                  : Effect.succeed(
                      streamingFixtureFromRaw(
                        makeIntradayMomentumTestSnapshot(
                          fixture.protocol,
                          { ...query, archiveWatermarks: [] },
                          { AAPL: -0.02 },
                        ),
                        query,
                      ).snapshot,
                    ),
            },
          })
          expect(target).toMatchObject({ _tag: 'Exit', target: { reason } })
        }).pipe(
          Effect.provideService(
            JevClient,
            entryProviderFixture({
              evaluate: () => Effect.die('Deterministic exit unexpectedly called Jev'),
            }),
          ),
          atObservation,
          Effect.provide(Logger.layer([logger])),
        ),
      )
      if (reason === JevExitReason.ProtectiveStop) {
        expect(diagnostics).toHaveLength(1)
        expect(diagnostics[0]).toMatchObject({
          referenceScope: 'IEX_EXCHANGE_ONLY_NOT_NBBO',
          feed: 'iex',
          pairedFeedComparisonAvailable: false,
          entrySpreadLimitBps: fixture.protocol.marketProfiles[0]?.maximumEntrySpreadBps,
        })
        expect(diagnostics[0]).not.toHaveProperty('bidPrice')
        expect(diagnostics[0]).not.toHaveProperty('askPrice')
        expect(diagnostics[0]).not.toHaveProperty('accountId')
      } else expect(diagnostics).toHaveLength(0)
    },
  )

  test('native held-position protection rechecks quotes without model observations', async () => {
    let calls = 0
    let signalReads = 0
    let protectiveReads = 0
    let adverseQuote = false
    await postgres.runtime.runPromise(
      Effect.gen(function* () {
        const { portfolio, managed } = yield* seedManagedPosition()
        const cycle = Option.getOrThrow(yield* (yield* CycleStore).read(nativeInput.cycleId))
        const input = {
          cycle,
          entryDecisionHash: portfolio.entryDecisionHash,
          authorityGenerationHash: nativeInput.authorityGenerationHash,
          protocol: fixture.protocol,
          calendar: managed.snapshot.manifest.calendar,
          brokerState: portfolio.brokerState,
          marketData: {
            check: Effect.void,
            verifyReference: fixtureStreamingReference,
            loadSnapshot: (query: Parameters<IntradayMarketDataService['loadSnapshot']>[0]) =>
              Effect.sync(() => {
                if (query.purpose === undefined) {
                  signalReads += 1
                  return managed.snapshot
                }
                protectiveReads += 1
                return streamingFixtureFromRaw(
                  makeIntradayMomentumTestSnapshot(
                    fixture.protocol,
                    { ...query, archiveWatermarks: [] },
                    { AAPL: adverseQuote ? -0.02 : 0.002 },
                  ),
                  query,
                ).snapshot
              }),
          },
        }
        expect(yield* evaluateJevPositionManagement(input)).toMatchObject({
          _tag: 'Wait',
          details: { waitReason: 'JEV_POSITION_HELD' },
        })
        expect(yield* evaluateJevPositionManagement(input)).toMatchObject({
          _tag: 'Wait',
          details: { waitReason: 'JEV_POSITION_HELD' },
        })
        expect(calls).toBe(0)
        expect(signalReads).toBe(0)
        expect(protectiveReads).toBe(2)
        adverseQuote = true
        expect(yield* evaluateJevPositionManagement(input)).toMatchObject({
          _tag: 'Exit',
          target: { reason: JevExitReason.ProtectiveStop },
        })
        expect(calls).toBe(0)
        expect(signalReads).toBe(0)
        expect(protectiveReads).toBe(3)
      }).pipe(
        Effect.provideService(
          JevClient,
          entryProviderFixture({
            evaluate: (request) =>
              Effect.sync(() => {
                calls += 1
                return nativeJevInference(request, fixture.observation.payload.observedAt, false)
              }),
          }),
        ),
        atObservation,
      ),
    )
  })

  test.each(['BTC/USD', 'ETH/USD', 'SOL/USD'])(
    'loads the exact net %s position only with posted inventory debit evidence',
    async (symbol) => {
      await postgres.runtime.runPromise(
        Effect.gen(function* () {
          const { portfolio } = yield* seedManagedPosition({ symbol, heldMinutes: 20 })
          const sql = yield* PgClient.PgClient
          const at = portfolio.brokerState.reconciliation.reconciledAt
          const state = {
            ...portfolio.brokerState,
            positions: portfolio.brokerState.positions.map((position) => ({
              ...position,
              quantityAtoms: '4987500000',
              costBasisMicros: '498750000',
            })),
          }
          const hash = Result.getOrThrow(reconciledStateHash(state))
          const r = {
            ...state.reconciliation,
            reconciliationId: '8'.repeat(64),
            expectedHash: hash,
            observedHash: hash,
          }
          yield* sql`INSERT INTO reconciliations (reconciliation_id,schema_version,account_id,expected_hash,observed_hash,content_hash,status,discrepancies,reconciled_at)
        VALUES (${r.reconciliationId},${r.schemaVersion},${r.accountId},${hash},${hash},${r.contentHash},'EXACT','[]'::jsonb,${at})`
          const brokerState = { ...state, reconciliation: r }
          const store = yield* JevPositionStore
          const input = { cycleId: nativeInput.cycleId, entryDecisionHash: portfolio.entryDecisionHash, brokerState }
          expect(Result.isFailure(yield* store.read(input).pipe(Effect.result))).toBeTrue()
          const fee = {
            accountId: r.accountId,
            activityId: 'native-coin-fee',
            date: at.slice(0, 10),
            netAmountMicros: '0',
            coinDebit: { symbol, quantityAtoms: '12500000', priceAtoms: '100000000000' },
          }
          yield* sql`INSERT INTO broker_fee_accounting(account_id,activity_id,fee_date,net_amount_micros,data,read_evidence,content_hash,ledger_plan_hash,tigerbeetle_cluster_id,tigerbeetle_ledger,first_observed_at,posted_at,coin_cost_basis_micros)
        VALUES (${r.accountId},${fee.activityId},${fee.date},0,${sql.json(fee)},'{}'::jsonb,${'9'.repeat(64)},${'9'.repeat(64)},1,1,${at},${at},1250000)`
          const actual = yield* store.read(input)
          expect(actual.entryFills).toEqual(portfolio.entryFills)
          expect(actual.entryInventoryDebit).toEqual({ quantityAtoms: '12500000', costBasisMicros: '1250000' })
          expect(actual.brokerState.positions[0]?.quantityAtoms).toBe('4987500000')
        }),
      )
    },
  )

  test.each([{ omitReceipt: true }, { receiptAt: '2026-09-04T14:31:00.000Z' }])(
    'rejects management when accounting was incomplete at reconciliation (%j)',
    async (options) => {
      let calls = 0
      await postgres.runtime.runPromise(
        Effect.gen(function* () {
          const { managed, portfolio } = yield* seedManagedPosition(options)
          const result = yield* (yield* JevPositionStore)
            .read({
              cycleId: nativeInput.cycleId,
              entryDecisionHash: portfolio.entryDecisionHash,
              brokerState: portfolio.brokerState,
            })
            .pipe(Effect.result)
          expect(Result.isFailure(result)).toBe(true)
          if (Result.isFailure(result)) expect(result.failure.cause).toMatchObject({ _tag: 'SchemaError' })
          const evaluation = yield* evaluateJevObservation({
            ...nativeInput,
            portfolio,
            snapshot: managed.snapshot,
          }).pipe(Effect.result)
          expect(Result.isFailure(evaluation)).toBe(true)
          expect(calls).toBe(0)
        }).pipe(
          Effect.provideService(
            JevClient,
            entryProviderFixture({
              evaluate: (request) =>
                Effect.sync(() => {
                  calls += 1
                  return nativeJevInference(request, fixture.observation.payload.observedAt, false)
                }),
            }),
          ),
          atObservation,
        ),
      )
    },
  )

  test('rejects a different entry decision and a fabricated reconciliation identifier', async () => {
    await postgres.runtime.runPromise(
      Effect.gen(function* () {
        const { portfolio } = yield* seedManagedPosition()
        const store = yield* JevPositionStore
        for (const input of [
          { cycleId: nativeInput.cycleId, entryDecisionHash: '0'.repeat(64), brokerState: portfolio.brokerState },
          {
            cycleId: nativeInput.cycleId,
            entryDecisionHash: portfolio.entryDecisionHash,
            brokerState: {
              ...portfolio.brokerState,
              reconciliation: { ...portfolio.brokerState.reconciliation, reconciliationId: '0'.repeat(64) },
            },
          },
        ])
          expect(Result.isFailure(yield* store.read(input).pipe(Effect.result))).toBe(true)
      }),
    )
  })

  test('verifyJevPortfolioSources admits bayn.intraday-alpha-target.v4 entries for durable position management', async () => {
    await postgres.runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        const { portfolio } = yield* seedManagedPosition()
        yield* sql.withTransaction(
          Effect.gen(function* () {
            yield* createUnprojectedCloseMetadata(sql)
            yield* sql`CREATE TEMP TABLE autonomous_cycle_shadow_decisions ON COMMIT DROP
              AS SELECT * FROM public.autonomous_cycle_shadow_decisions`
            yield* sql`UPDATE autonomous_cycle_shadow_decisions
              SET document = jsonb_set(document, '{strategyDecision,schemaVersion}', '"bayn.intraday-alpha-target.v4"'::jsonb)
              WHERE cycle_id = ${nativeInput.cycleId} AND decision_hash = ${portfolio.entryDecisionHash}`
            yield* verifyJevPortfolioSources(sql, nativeInput.cycleId, portfolio)
            yield* sql`UPDATE autonomous_cycle_shadow_decisions
              SET document = jsonb_set(document, '{strategyDecision,schemaVersion}', '"bayn.intraday-alpha-target.v99"'::jsonb)
              WHERE cycle_id = ${nativeInput.cycleId} AND decision_hash = ${portfolio.entryDecisionHash}`
            expect(
              Result.isFailure(
                yield* verifyJevPortfolioSources(sql, nativeInput.cycleId, portfolio).pipe(Effect.result),
              ),
            ).toBe(true)
          }),
        )
      }),
    )
  })

  test('verifyJevPortfolioSources during Manage admits active sibling closing LIMIT intents backed by durable closure while rejecting unclosed and unknown intents', async () => {
    await postgres.runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        const { portfolio } = yield* seedManagedPosition()
        const siblingCycleId = 'e'.repeat(64)
        const siblingIntentId = '7'.repeat(64)
        const unclosedIntentId = '9'.repeat(64)
        const unknownIntentId = '8'.repeat(64)
        yield* sql.withTransaction(
          Effect.gen(function* () {
            yield* sql`CREATE TEMP TABLE autonomous_cycles ON COMMIT DROP AS SELECT * FROM public.autonomous_cycles`
            yield* sql`CREATE TEMP TABLE intents ON COMMIT DROP AS SELECT * FROM public.intents`
            yield* sql`CREATE TEMP TABLE autonomous_cycle_paper_closures ON COMMIT DROP AS SELECT * FROM public.autonomous_cycle_paper_closures`
            yield* sql`CREATE TEMP TABLE sibling_cycle ON COMMIT DROP AS SELECT * FROM autonomous_cycles WHERE cycle_id = ${nativeInput.cycleId} LIMIT 1`
            yield* sql`UPDATE sibling_cycle SET cycle_id = ${siblingCycleId}, state = 'ACTIVE'`
            yield* sql`INSERT INTO autonomous_cycles SELECT * FROM sibling_cycle`
            yield* sql`INSERT INTO intents (
              intent_id, schema_version, risk_decision_id, account_id, client_order_id, symbol, side, order_type,
              time_in_force, quantity_atoms, notional_limit_micros, state, terminal_outcome, state_version,
              created_at, updated_at, strategy_name, cycle_id, decision_hash, policy_hash,
              authority_generation_hash, replan_generation_hash, limit_price_micros, protection
            )
            SELECT
              ${siblingIntentId}, schema_version, risk_decision_id, account_id, 'sibling-close-client', 'NVDA',
              'SELL', 'LIMIT', 'IOC', quantity_atoms, notional_limit_micros, 'ACKNOWLEDGED', NULL, 1,
              created_at, updated_at, strategy_name, ${siblingCycleId}, decision_hash, policy_hash,
              authority_generation_hash, replan_generation_hash, limit_price_micros, NULL
            FROM intents LIMIT 1`
            yield* sql`INSERT INTO intents (
              intent_id, schema_version, risk_decision_id, account_id, client_order_id, symbol, side, order_type,
              time_in_force, quantity_atoms, notional_limit_micros, state, terminal_outcome, state_version,
              created_at, updated_at, strategy_name, cycle_id, decision_hash, policy_hash,
              authority_generation_hash, replan_generation_hash, limit_price_micros, protection
            )
            SELECT
              ${unclosedIntentId}, schema_version, risk_decision_id, account_id, 'sibling-unclosed-client', 'NVDA',
              'SELL', 'LIMIT', 'IOC', quantity_atoms, notional_limit_micros, 'ACKNOWLEDGED', NULL, 1,
              created_at, updated_at, strategy_name, ${siblingCycleId}, decision_hash, policy_hash,
              authority_generation_hash, replan_generation_hash, limit_price_micros, NULL
            FROM intents LIMIT 1`
            yield* sql`INSERT INTO autonomous_cycle_paper_closures (cycle_id, document, created_at, expires_at)
            VALUES (
              ${siblingCycleId},
              ${sql.json({ document: { orderedIntentIds: [siblingIntentId] } })},
              NOW(),
              NOW() + interval '5 minutes'
            )`
            const siblingOrder = {
              ...portfolio.brokerState.orders[0]!,
              brokerOrderId: 'sibling-close-order',
              clientOrderId: 'sibling-close-client',
              intentId: siblingIntentId,
              symbol: 'NVDA',
              side: OrderSide.Sell,
              orderType: OrderType.Limit,
              status: OrderStatus.New,
            }
            const withSibling = {
              ...portfolio,
              concurrentDisjointPositions: true as const,
              brokerState: {
                ...portfolio.brokerState,
                orders: [...portfolio.brokerState.orders, siblingOrder],
              },
            }
            yield* verifyJevPortfolioSources(sql, nativeInput.cycleId, withSibling)
            const withUnclosed = {
              ...withSibling,
              brokerState: {
                ...withSibling.brokerState,
                orders: [...portfolio.brokerState.orders, { ...siblingOrder, intentId: unclosedIntentId }],
              },
            }
            expect(
              Result.isFailure(
                yield* verifyJevPortfolioSources(sql, nativeInput.cycleId, withUnclosed).pipe(Effect.result),
              ),
            ).toBe(true)
            const withUnknown = {
              ...withSibling,
              brokerState: {
                ...withSibling.brokerState,
                orders: [...portfolio.brokerState.orders, { ...siblingOrder, intentId: unknownIntentId }],
              },
            }
            expect(
              Result.isFailure(
                yield* verifyJevPortfolioSources(sql, nativeInput.cycleId, withUnknown).pipe(Effect.result),
              ),
            ).toBe(true)
          }),
        )
      }),
    )
  })
})

const captureProtectionSpans = (throwOnAttribute = false, stage = 'bayn.postgres.writer-fence') => {
  const prefix =
    stage === 'bayn.postgres.writer-fence' ? 'bayn.protection_release.record.' : 'bayn.protection_release.probe.'
  const spans: Array<Record<string, unknown>> = []
  const tracer = Tracer.make({
    span(options) {
      const span = new Tracer.NativeSpan(options)
      const original = span.attribute.bind(span)
      const recorded: Record<string, unknown> = {}
      if (options.name === stage) spans.push(recorded)
      span.attribute = (key, value) => {
        if (throwOnAttribute && key.startsWith(prefix)) throw new Error('telemetry sink failure')
        if (key.startsWith(prefix)) recorded[key] = value
        original(key, value)
      }
      return span
    },
  })
  return { layer: Layer.succeed(Tracer.Tracer, tracer), last: () => spans.at(-1), all: () => spans }
}

const insertFeeAccounting = (
  sql: PgClient.PgClient,
  accountId: string,
  activityId: string,
  feeDate: string,
  observedAt: string,
  postedAt: string | null,
  hashChar: string,
) =>
  sql`INSERT INTO broker_fee_accounting (account_id, activity_id, fee_date, net_amount_micros, data, read_evidence,
    content_hash, ledger_plan_hash, tigerbeetle_cluster_id, tigerbeetle_ledger, first_observed_at, posted_at)
    VALUES (${accountId}, ${activityId}, ${feeDate}, -10000,
      ${sql.json({ accountId, activityId, date: feeDate, netAmountMicros: '-10000' })},
      '{}'::jsonb, ${hashChar.repeat(64)}, ${hashChar.repeat(64)}, 1, 1, ${observedAt}, ${postedAt})`.pipe(
    Effect.asVoid,
  )

const insertProtectionOrderEvent = (
  sql: PgClient.PgClient,
  eventId: string,
  sequence: number,
  observedAt: string,
  intentId: string,
  brokerOrderId: string,
  quantityAtoms: string,
  levels: { readonly stopLimitPriceMicros: string; readonly stopPriceMicros: string },
  status: 'NEW' | 'PENDING' | 'PARTIALLY_FILLED' | 'CANCELED',
  projection?: {
    readonly parent: string
    readonly filled: string
    readonly tif?: TimeInForce
    readonly profitPrice?: string
  },
) =>
  sql.withTransaction(
    Effect.gen(function* () {
      const profit = projection?.profitPrice
      const providerUpdatedAt = Result.getOrThrow(sourceTimestamp(observedAt))
      yield* sql`INSERT INTO broker_events (event_id, schema_version, content_hash, event_kind, broker, account_id,
        source_event_id, source_sequence, occurred_at, observed_at)
        VALUES (${eventId}, 'bayn.paper-broker-event.v1', ${eventId}, 'ORDER', 'ALPACA', ${replayAccountId},
          ${`order:${brokerOrderId}:${providerUpdatedAt}`}, ${sequence}, ${observedAt}, ${observedAt})`
      yield* sql`INSERT INTO orders (event_id, account_id, schema_version, broker_order_id, client_order_id, intent_id,
        symbol, side, order_type, time_in_force, quantity_atoms, filled_quantity_atoms, limit_price_micros, stop_price_micros,
        status, broker_updated_at,parent_broker_order_id)
        VALUES (${eventId}, ${replayAccountId}, 'bayn.order.v3', ${brokerOrderId}, ${profit === undefined ? 'stop-client' : 'tp-client'}, ${intentId},
          'AAPL', 'SELL', ${profit === undefined ? 'STOP_LIMIT' : 'LIMIT'}, ${projection?.tif ?? TimeInForce.Day}, ${quantityAtoms}, ${projection?.filled ?? '0'}, ${profit ?? levels.stopLimitPriceMicros},
          ${profit === undefined ? levels.stopPriceMicros : null}, ${status}, ${providerUpdatedAt},${projection?.parent ?? null})`
    }),
  )

const seedProtectionReleaseReadback = (options?: {
  readonly observedAt?: string
  readonly sessionTimeZone?: string
  readonly cancelDelayMs?: number
  readonly withBenignActivity?: boolean
  readonly earlyCancellation?: boolean
  readonly heldStop?: boolean
  readonly cancelProfit?: boolean
  readonly retainedCount?: 1 | 2 | 3 | 4
  readonly partialProfitAtoms?: string
  readonly partialStopAtoms?: string
  readonly orderIds?: { readonly profit: string; readonly stop: string }
  readonly entryDocument?: ExecutionDecisionDocument
  readonly reserveClaim?: boolean
}) =>
  Effect.gen(function* () {
    const sql = yield* PgClient.PgClient
    if (options?.sessionTimeZone !== undefined) yield* sql.unsafe(`SET TIME ZONE '${options.sessionTimeZone}'`)
    const entryDocument = options?.entryDocument
    const { managed, portfolio } = yield* seedManagedPosition({
      nativeProtection: 'strategy',
      ...(entryDocument === undefined
        ? {}
        : {
            entryDocument,
            completeNativeEntry: true,
            settleEntry: true,
            observedAt: utcInstantFromEpochMillis(Date.parse(entryDocument.createdAt) + 3 * 60_000 + 2_000),
          }),
      ...(options?.observedAt === undefined ? {} : { observedAt: options.observedAt }),
    })
    const cycle = Option.getOrThrow(yield* (yield* CycleStore).read(nativeInput.cycleId))
    const intentId = portfolio.entryIntentIds[0]
    const entryOrder = portfolio.brokerState.orders[0]
    const position = portfolio.brokerState.positions[0]
    const levels = portfolio.exitPolicy.plans['AAPL']?.levels
    if (intentId === undefined || entryOrder === undefined || position === undefined || levels === undefined)
      throw new Error('Expected managed protection position')

    const observedAt = managed.observation.payload.observedAt
    const reconciledAt = portfolio.brokerState.reconciliation.reconciledAt
    const parentBrokerOrderId = entryOrder.brokerOrderId
    const profitBrokerOrderId = options?.orderIds?.profit ?? 'protective-tp-child'
    const stopBrokerOrderId = options?.orderIds?.stop ?? 'protective-stop-child'
    const profitFilled = options?.partialProfitAtoms ?? '0'
    const stopFilled = options?.partialStopAtoms ?? '0'
    const profitQuantity = String(BigInt(position.quantityAtoms) - BigInt(stopFilled))
    const stopQuantity = String(BigInt(position.quantityAtoms) - BigInt(profitFilled))
    const remainingAtoms = String(BigInt(stopQuantity) - BigInt(stopFilled))
    const activePosition =
      remainingAtoms === position.quantityAtoms
        ? position
        : {
            ...position,
            quantityAtoms: remainingAtoms,
            costBasisMicros: String(
              (BigInt(position.costBasisMicros) * BigInt(remainingAtoms)) / BigInt(position.quantityAtoms),
            ),
          }
    const ordersWithChildren = [
      {
        ...entryOrder,
        timeInForce: TimeInForce.Day,
        quantityAtoms: position.quantityAtoms,
        filledQuantityAtoms: position.quantityAtoms,
        status: OrderStatus.Filled,
      },
      {
        ...entryOrder,
        timeInForce: TimeInForce.Day,
        brokerOrderId: profitBrokerOrderId,
        parentBrokerOrderId,
        clientOrderId: 'tp-client',
        side: OrderSide.Sell,
        orderType: OrderType.Limit,
        quantityAtoms: profitQuantity,
        filledQuantityAtoms: profitFilled,
        limitPriceMicros: levels.profitLimitPriceMicros,
        status:
          profitFilled !== '0'
            ? OrderStatus.PartiallyFilled
            : options?.heldStop || stopFilled !== '0'
              ? OrderStatus.New
              : OrderStatus.Pending,
      },
      {
        ...entryOrder,
        timeInForce: TimeInForce.Day,
        brokerOrderId: stopBrokerOrderId,
        parentBrokerOrderId,
        clientOrderId: 'stop-client',
        side: OrderSide.Sell,
        orderType: OrderType.StopLimit,
        quantityAtoms: stopQuantity,
        filledQuantityAtoms: stopFilled,
        limitPriceMicros: levels.stopLimitPriceMicros,
        stopPriceMicros: levels.stopPriceMicros,
        status:
          stopFilled !== '0' ? OrderStatus.PartiallyFilled : options?.heldStop ? OrderStatus.Pending : OrderStatus.New,
      },
    ]
    const siblings = ['AMZN', 'NVDA', 'QQQ', 'SMH'].slice(0, options?.retainedCount ?? 0).map((symbol, index) => ({
      symbol,
      assetId: 'asset-' + symbol.toLowerCase(),
      intentId: String(4 + index).repeat(64),
      prefix: index === 0 ? 'other-' : symbol + '-',
    }))
    const concurrent = siblings.length > 0
    const retainedOrders = siblings.flatMap(({ symbol, intentId, prefix }) =>
      ordersWithChildren.map((order) => ({
        ...order,
        symbol,
        intentId,
        clientOrderId: prefix + order.clientOrderId,
        brokerOrderId: prefix + order.brokerOrderId,
        ...(order.parentBrokerOrderId === undefined ? {} : { parentBrokerOrderId: prefix + order.parentBrokerOrderId }),
      })),
    )
    const fullBook = {
      ...portfolio.brokerState,
      orders: [...retainedOrders, ...ordersWithChildren],
      positions: [...siblings.map(({ symbol }) => ({ ...activePosition, symbol })), activePosition],
    }
    const book = {
      ...portfolio.brokerState,
      positions: [activePosition],
      orders: ordersWithChildren.toSorted((a, b) => compareCodePoint(a.brokerOrderId, b.brokerOrderId)),
    }
    const nextHash = Result.getOrThrow(reconciledStateHash(book))
    const reconciliationId = concurrent ? 'f0'.repeat(32) : 'f'.repeat(64)
    const stateWithChildren = {
      ...book,
      reconciliation: {
        ...portfolio.brokerState.reconciliation,
        reconciliationId,
        expectedHash: nextHash,
        observedHash: nextHash,
      },
    }
    yield* sql`INSERT INTO reconciliations (reconciliation_id, schema_version, account_id, expected_hash, observed_hash,
      content_hash, status, discrepancies, reconciled_at)
      VALUES (${reconciliationId}, ${stateWithChildren.reconciliation.schemaVersion}, ${replayAccountId},
        ${nextHash}, ${nextHash}, ${stateWithChildren.reconciliation.contentHash}, 'EXACT', '[]'::jsonb, ${reconciledAt})`

    const orderBase = {
      accountId: replayAccountId,
      createdAt: reconciledAt,
      assetId: 'asset-aapl',
      symbol: 'AAPL',
      assetClass: AssetClass.UsEquity as const,
      quantityAtoms: position.quantityAtoms,
      orderClass: OrderClass.Bracket as const,
      timeInForce: BrokerTimeInForce.Day as const,
      extendedHours: false,
    } as const
    const intents = yield* IntentStore
    const { intent } = Option.getOrThrow(yield* intents.read(intentId))
    const parentOrder = {
      ...orderBase,
      brokerOrderId: parentBrokerOrderId,
      clientOrderId: intent.clientOrderId,
      filledQuantityAtoms: position.quantityAtoms,
      orderType: BrokerOrderType.Limit,
      side: BrokerOrderSide.Buy,
      limitPriceMicros: intent.limitPriceMicros,
      status: BrokerOrderStatus.Filled,
    } as const
    if (stopFilled !== '0') {
      const events = makeBrokerEventInterpreter(sql, yield* WriterFence)
      yield* events.ingest(
        Result.getOrThrow(
          orderObservation(
            { ...parentOrder, observedAt: reconciledAt, updatedAt: reconciledAt },
            { requestId: 'entry', status: 200, contentHash: 'b'.repeat(64), observedAt: reconciledAt },
            intentId,
          ),
        ),
      )
    }
    for (const order of ordersWithChildren.slice(1)) {
      const { filledQuantityAtoms, brokerOrderId, clientOrderId, orderType } = order
      if (filledQuantityAtoms === '0') continue
      const isStop = orderType === OrderType.StopLimit
      const partialEventId = (isStop ? 'c' : 'd').repeat(64)
      const fillId = isStop ? 'partial-stop-fill-1' : 'partial-tp-fill-1'
      const sequence = isStop ? 98 : 99
      const priceAtoms = `${order.limitPriceMicros}000`
      const notional = ((BigInt(filledQuantityAtoms) * BigInt(priceAtoms)) / 1_000_000_000_000n).toString()
      yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* sql`INSERT INTO broker_events (event_id, schema_version, content_hash, event_kind, broker, account_id,
            source_event_id, source_sequence, occurred_at, observed_at) VALUES (${partialEventId}, 'bayn.paper-broker-event.v1',
            ${partialEventId}, 'FILL', 'ALPACA', ${replayAccountId}, ${fillId}, ${sequence}, ${reconciledAt}, ${reconciledAt})`
          yield* sql`INSERT INTO fills (event_id, account_id, schema_version, fill_id, broker_order_id, client_order_id,
            intent_id, symbol, side, quantity_atoms, price_atoms, fee_micros, source_timestamp)
            VALUES (${partialEventId}, ${replayAccountId}, 'bayn.fill.v2', ${fillId}, ${brokerOrderId},
            ${clientOrderId}, ${intentId}, 'AAPL', 'SELL', ${filledQuantityAtoms}, ${priceAtoms}, '0', ${reconciledAt.replace('Z', '000000Z')})`
          yield* sql`INSERT INTO accounting_transactions (transaction_id, schema_version, broker_event_id, intent_id, account_id,
            symbol, side, quantity_atoms, price_atoms, notional_micros, fee_micros, cost_basis_micros, realized_pnl_micros,
            quantity_delta_atoms, cost_basis_delta_micros, cash_delta_micros, ledger_plan_hash, content_hash, occurred_at)
            VALUES (${partialEventId}, 'bayn.accounting-transaction.v2', ${partialEventId}, ${intentId}, ${replayAccountId},
            'AAPL', 'SELL', ${filledQuantityAtoms}, ${priceAtoms}, ${notional}, '0', ${notional}, '0',
            ${'-' + filledQuantityAtoms}, ${'-' + notional}, ${notional}, ${partialEventId}, ${partialEventId}, ${reconciledAt})`
          yield* sql`INSERT INTO accounting_receipts (receipt_id, schema_version, intent_id, broker_event_id,
            tigerbeetle_cluster_id, tigerbeetle_ledger, account_ids, transfer_ids, debit_micros, credit_micros,
            content_hash, recorded_at) VALUES (${partialEventId}, 'bayn.paper-accounting-receipt.v1', ${intentId},
            ${partialEventId}, 1, 1, ARRAY[1,2]::numeric[], ARRAY[${sequence}]::numeric[], ${notional}, ${notional},
            ${partialEventId}, ${reconciledAt})`
        }),
      )
    }

    yield* insertProtectionOrderEvent(
      sql,
      '7'.repeat(64),
      100,
      reconciledAt,
      intentId,
      stopBrokerOrderId,
      stopQuantity,
      levels,
      stopFilled !== '0' ? 'PARTIALLY_FILLED' : options?.heldStop ? 'PENDING' : 'NEW',
      { parent: parentBrokerOrderId, filled: stopFilled },
    )

    if (options?.cancelProfit || stopFilled !== '0')
      yield* insertProtectionOrderEvent(
        sql,
        '6'.repeat(64),
        97,
        reconciledAt,
        intentId,
        profitBrokerOrderId,
        profitQuantity,
        levels,
        profitFilled === '0' ? 'NEW' : 'PARTIALLY_FILLED',
        { parent: parentBrokerOrderId, filled: profitFilled, profitPrice: levels.profitLimitPriceMicros },
      )

    yield* TestClock.setTime(Date.parse(observedAt))
    const management = yield* evaluateJevPositionManagement({
      cycle,
      entryDecisionHash: portfolio.entryDecisionHash,
      authorityGenerationHash: nativeInput.authorityGenerationHash,
      protocol: fixture.protocol,
      calendar: managed.snapshot.manifest.calendar,
      brokerState: stateWithChildren,
      marketData: {
        check: Effect.void,
        verifyReference: fixtureStreamingReference,
        loadSnapshot: (query: Parameters<IntradayMarketDataService['loadSnapshot']>[0]) =>
          Effect.succeed(
            streamingFixtureFromRaw(
              makeIntradayMomentumTestSnapshot(fixture.protocol, { ...query, archiveWatermarks: [] }, { AAPL: -0.02 }),
              query,
            ).snapshot,
          ),
      },
    })
    if (management._tag !== 'Exit') throw new Error('Expected verified exit trigger')

    const cancelMs = Date.parse(observedAt) + (options?.cancelDelayMs ?? 123)
    yield* TestClock.setTime(cancelMs)
    yield* sql`UPDATE simulated_execution_clocks SET observed_at = ${utcInstantFromEpochMillis(cancelMs)} WHERE account_id = ${replayAccountId}`
    let target = management.target
    if (concurrent) {
      const hash = Result.getOrThrow(reconciledStateHash(fullBook))
      const reconciliation = {
        ...stateWithChildren.reconciliation,
        reconciliationId: 'f'.repeat(64),
        expectedHash: hash,
        observedHash: hash,
      }
      yield* sql`INSERT INTO reconciliations (reconciliation_id, schema_version, account_id, expected_hash, observed_hash,
        content_hash, status, discrepancies, reconciled_at)
        VALUES (${reconciliation.reconciliationId}, ${reconciliation.schemaVersion}, ${replayAccountId},
          ${hash}, ${hash}, ${reconciliation.contentHash}, 'EXACT', '[]'::jsonb, ${reconciledAt})`
      target = {
        ...target,
        evidence: {
          ...target.evidence,
          portfolio: {
            ...target.evidence.portfolio,
            concurrentDisjointPositions: true,
            brokerState: { ...fullBook, reconciliation },
          },
        },
      }
    }
    const canceledId = options?.cancelProfit ? profitBrokerOrderId : stopBrokerOrderId
    const started = yield* intents.beginProtectionCancel(intentId, canceledId, observedAt, target)
    if (started._tag !== 'New') throw new Error(`Expected new cancel command, got ${started._tag}`)
    const acceptMs = cancelMs + 50
    const accepted = yield* intents.recordProtectionCancelAccepted(started.command, {
      brokerOrderId: canceledId,
      requestHash: Result.getOrThrow(
        canonicalHashV1Result({ operation: MutationOperation.Cancel, brokerOrderId: canceledId }),
      ),
      evidence: {
        requestId: 'protection-cancel-receipt',
        status: 204,
        contentHash: Result.getOrThrow(canonicalHashV1Result(null)),
        observedAt: utcInstantFromEpochMillis(acceptMs),
      },
    })
    if (accepted._tag !== 'Accepted') throw new Error('Expected accepted protection cancel receipt')

    const revision = 'a'.repeat(40)
    if (options?.withBenignActivity) {
      const feeDate = reconciledAt.slice(0, 10)
      const beforeReconciled = new Date(Date.parse(reconciledAt) - 1_000).toISOString()
      const afterReconciled = new Date(Date.parse(reconciledAt) + 1_000).toISOString()
      const otherAccount = 'other-account-unrelated'
      yield* insertFeeAccounting(sql, replayAccountId, 'posted-fee-1', feeDate, reconciledAt, reconciledAt, '1')
      yield* insertFeeAccounting(sql, otherAccount, 'other-unposted-fee', feeDate, reconciledAt, null, '4')
      yield* sql`INSERT INTO broker_source_events (account_id, event_id, source_revision, received_at, recorded_at, event_kind)
        VALUES (${replayAccountId}, ${'6'.repeat(64)}, ${revision}, ${beforeReconciled}::timestamptz, ${beforeReconciled}::timestamptz, 'LEGACY_RECEIPT'),
          (${otherAccount}, ${'8'.repeat(64)}, ${revision}, ${afterReconciled}::timestamptz, ${afterReconciled}::timestamptz, 'LEGACY_RECEIPT')`
    }

    const obsStore = makeBrokerObservationStore(sql, replayAccountId, revision, 60_000, valkeyFixture().cache)
    yield* obsStore.activate(0)
    yield* sql`UPDATE broker_observations SET protection_read_expires_at = clock_timestamp() + interval '60 seconds',
      protection_read_cost_ms = 600 WHERE account_id = ${replayAccountId}`
    yield* obsStore.invalidate

    if (options?.earlyCancellation) {
      yield* TestClock.setTime(acceptMs + 100)
      yield* insertProtectionOrderEvent(
        sql,
        'a'.repeat(64),
        101,
        utcInstantFromEpochMillis(acceptMs + 50),
        intentId,
        stopBrokerOrderId,
        position.quantityAtoms,
        levels,
        'CANCELED',
        { parent: parentBrokerOrderId, filled: '0' },
      )
    }
    const fixtureIntents: typeof intents = {
      ...intents,
      read: (id) => {
        const sibling = siblings.find((entry) => entry.intentId === id)
        if (sibling === undefined) return intents.read(id)
        return intents.read(intentId).pipe(
          Effect.map(
            Option.map((stored) => ({
              ...stored,
              intent: {
                ...stored.intent,
                symbol: sibling.symbol,
                clientOrderId: sibling.prefix + stored.intent.clientOrderId,
                intentId: id,
              },
            })),
          ),
        )
      },
    }
    const basis = yield* readProtectionReleaseBasis(replayAccountId, nativeInput.cycleId).pipe(
      Effect.provideService(IntentStore, fixtureIntents),
    )
    if (basis === undefined) return yield* Effect.fail('NoProtectionReleaseBasis' as const)
    const reserveClaim = options?.reserveClaim ?? true
    const claimId = 'release-read-claim-1'
    const [debt] = concurrent
      ? yield* sql`UPDATE broker_observations SET next_poll_not_before=clock_timestamp()+interval '10 seconds'
        WHERE account_id=${replayAccountId}
        RETURNING ceil(extract(epoch from next_poll_not_before)*1000)::double precision AS "startsAtMs"`
      : []
    const paidAt = reserveClaim
      ? yield* obsStore.reserveProtectionRead(basis.command, claimId, 1_800, basis.retainedIntents.length)
      : undefined
    if (reserveClaim && paidAt === undefined) throw new Error('Expected durable protection read reservation')
    if (concurrent && reserveClaim) expect(paidAt).toBe(Number(debt?.['startsAtMs']) + 600 * (4 + siblings.length * 2))

    const readMs = acceptMs + 424
    const readAt = utcInstantFromEpochMillis(readMs)
    yield* TestClock.setTime(readMs)
    const readEvidence = { requestId: 'readback-1', status: 200, contentHash: '8'.repeat(64), observedAt: readAt }
    const readMock: Pick<BrokerReadShape, 'orderByClientId' | 'orderById' | 'orders' | 'positions' | 'account'> = {
      orderById: () => Effect.die(new Error('Unexpected held stop read')),
      account: shortEntryBrokerReads(portfolio.brokerState.account, readAt).account,
      orders: () => Effect.succeed({ evidence: readEvidence, value: [] }),
      positions: Effect.succeed({
        evidence: readEvidence,
        value: [
          {
            accountId: replayAccountId,
            assetId: 'asset-aapl',
            symbol: 'AAPL',
            exchange: AssetExchange.Nasdaq,
            assetClass: AssetClass.UsEquity,
            side: PositionSide.Long,
            quantityAtoms: activePosition.quantityAtoms,
            averageEntryPriceMicros: activePosition.averageEntryPriceMicros,
            costBasisMicros: activePosition.costBasisMicros,
            marketPriceMicros: activePosition.marketPriceMicros,
            marketValueMicros: activePosition.marketValueMicros,
            unrealizedPnlMicros: activePosition.unrealizedPnlMicros,
            observedAt: readAt,
          },
        ],
      }),
      orderByClientId: () =>
        Effect.succeed({
          evidence: readEvidence,
          value: {
            ...parentOrder,
            observedAt: readAt,
            legs: [
              {
                ...orderBase,
                brokerOrderId: profitBrokerOrderId,
                parentBrokerOrderId,
                clientOrderId: 'tp-client',
                observedAt: readAt,
                quantityAtoms: profitQuantity,
                filledQuantityAtoms: profitFilled,
                orderType: BrokerOrderType.Limit,
                side: BrokerOrderSide.Sell,
                limitPriceMicros: levels.profitLimitPriceMicros,
                status: BrokerOrderStatus.Canceled,
                ...(profitFilled === '0' && !options?.cancelProfit ? {} : { canceledAt: readAt }),
              },
              {
                ...orderBase,
                brokerOrderId: stopBrokerOrderId,
                parentBrokerOrderId,
                clientOrderId: 'stop-client',
                observedAt: readAt,
                quantityAtoms: stopQuantity,
                filledQuantityAtoms: stopFilled,
                orderType: BrokerOrderType.StopLimit,
                side: BrokerOrderSide.Sell,
                limitPriceMicros: levels.stopLimitPriceMicros,
                stopPriceMicros: levels.stopPriceMicros,
                status: BrokerOrderStatus.Canceled,
                ...(options?.cancelProfit || stopFilled !== '0' ? { canceledAt: readAt } : {}),
              },
            ],
          },
        }),
    }
    const read = yield* Effect.gen(function* () {
      if (!concurrent) return readMock
      const root = yield* readMock.orderByClientId(basis.protectionIntent.clientOrderId)
      const positions = yield* readMock.positions
      const held = positions.value[0]
      if (held === undefined) throw new Error('Expected protected inventory')
      const groups = siblings.map(({ symbol, prefix, assetId }) => {
        const legs = root.value.legs?.map(({ canceledAt: _removed, ...leg }) => ({
          ...leg,
          symbol,
          assetId,
          brokerOrderId: prefix + leg.brokerOrderId,
          parentBrokerOrderId: prefix + parentBrokerOrderId,
          clientOrderId: prefix + leg.clientOrderId,
          status: leg.orderType === BrokerOrderType.Limit ? BrokerOrderStatus.New : BrokerOrderStatus.Held,
          updatedAt: reconciledAt,
        }))
        const [profit, stop] = legs ?? []
        if (profit === undefined || stop === undefined) throw new Error('Expected another bracket')
        const parent = {
          ...root,
          value: {
            ...root.value,
            symbol,
            assetId,
            clientOrderId: prefix + root.value.clientOrderId,
            brokerOrderId: prefix + parentBrokerOrderId,
            legs: [profit, stop],
          },
        }
        return { parent, profit, stop, position: { ...held, symbol, assetId } }
      })
      return {
        ...readMock,
        positions: Effect.succeed({ ...positions, value: [...groups.map((group) => group.position), held] }),
        orderByClientId: (clientOrderId: string) => {
          const group = groups.find((g) => g.parent.value.clientOrderId === clientOrderId)
          return group === undefined ? readMock.orderByClientId(clientOrderId) : Effect.succeed(group.parent)
        },
        orders: () => Effect.succeed({ evidence: readEvidence, value: groups.map((group) => group.profit) }),
        orderById: (id: string) => {
          const group = groups.find((g) => g.stop.brokerOrderId === id)
          return group === undefined
            ? Effect.die(new Error('Unexpected direct order read'))
            : Effect.succeed({ evidence: readEvidence, value: group.stop })
        },
      }
    })
    const proof = yield* readProtectionRelease(read, basis, 60_000)
    if (proof._tag !== 'VerifiedProtectionRelease') throw new Error(`Expected verified readback, got ${proof.reason}`)
    if (paidAt !== undefined) yield* obsStore.settleProtectionRead(claimId, paidAt)
    return {
      sql,
      obsStore,
      basis,
      proof,
      readMock: read,
      fixtureIntents,
      claimId,
      intentId,
      readAt,
      readMs,
      reconciledAt,
      levels,
      revision,
      profitBrokerOrderId,
      stopBrokerOrderId,
    }
  })

type SeededRelease = Effect.Success<ReturnType<typeof seedProtectionReleaseReadback>>

const makeBracketNotification =
  ({ basis, readAt, revision }: Pick<SeededRelease, 'basis' | 'readAt' | 'revision'>) =>
  (
    eventId: string,
    brokerEvent: string,
    orderId: string,
    overrides: Record<string, unknown> = {},
    extraData: Record<string, unknown> = {},
  ) => {
    const leg = basis.trigger.evidence.portfolio.brokerState.orders.find((order) => order.brokerOrderId === orderId)
    if (!leg?.quantityAtoms || !leg.clientOrderId || !leg.limitPriceMicros) throw new Error('Unknown bracket leg')
    const orderType = leg.orderType === OrderType.StopLimit ? 'stop_limit' : 'limit'
    const price = microsToAlpacaDecimal(BigInt(leg.limitPriceMicros))
    return {
      _tag: 'TradeUpdate' as const,
      schemaVersion: 'bayn.broker-notification.v1' as const,
      eventId,
      receivedAt: readAt,
      session: {
        identityHash: '1'.repeat(64),
        accountId: replayAccountId,
        environment: BrokerEnvironment.Sandbox as BrokerEnvironment.Sandbox,
        credentialHash: '2'.repeat(64),
        sessionId: '00000000-0000-4000-8000-000000000002',
        sourceRevision: revision,
        verifiedAt: readAt,
        authenticatedAt: readAt,
        subscribedAt: readAt,
      },
      frameJson: JSON.stringify({
        stream: 'trade_updates',
        data: {
          event: brokerEvent,
          timestamp: readAt,
          order: {
            id: orderId,
            client_order_id: leg.clientOrderId,
            created_at: basis.trigger.evidence.portfolio.brokerState.reconciliation.reconciledAt,
            updated_at: readAt,
            submitted_at: basis.trigger.evidence.portfolio.brokerState.reconciliation.reconciledAt,
            filled_at: null,
            expired_at: null,
            canceled_at: brokerEvent === 'canceled' ? readAt : null,
            failed_at: null,
            replaced_at: null,
            replaced_by: null,
            replaces: null,
            asset_id: '00000000-0000-4000-8000-000000000001',
            symbol: leg.symbol,
            asset_class: 'us_equity',
            notional: null,
            qty: quantityToDecimal(BigInt(leg.quantityAtoms)),
            filled_qty: quantityToDecimal(BigInt(leg.filledQuantityAtoms)),
            filled_avg_price: leg.filledQuantityAtoms === '0' ? null : price,
            order_class: 'bracket',
            order_type: orderType,
            type: orderType,
            side: 'sell',
            time_in_force: 'day',
            limit_price: price,
            stop_price: leg.stopPriceMicros === undefined ? null : microsToAlpacaDecimal(BigInt(leg.stopPriceMicros)),
            status: brokerEvent,
            extended_hours: false,
            legs: null,
            trail_percent: null,
            trail_price: null,
            hwm: null,
            ...overrides,
          },
          ...extraData,
        },
      }),
    }
  }

const pendingStopNotification = (seeded: SeededRelease, readAt: string, eventId: string, updatedAt = readAt) =>
  makeBracketNotification({ ...seeded, readAt })(eventId, 'pending_cancel', seeded.stopBrokerOrderId, {
    updated_at: updatedAt,
    group_role: 'stop_loss',
    group_id: '55555555-5555-4555-8555-555555555555',
  })

const projectPendingStop = (seeded: SeededRelease, notification: ReturnType<typeof pendingStopNotification>) =>
  Effect.gen(function* () {
    const { sql, obsStore, stopBrokerOrderId } = seeded
    const stop = yield* obsStore.readProtectionOrder(stopBrokerOrderId, 'stop-client')
    if (stop === undefined) throw new Error('Missing bound protection order')
    const projection = projectBrokerTradeUpdate(notification, yield* readIntentBindings(sql, replayAccountId), stop)
    if (projection._tag !== 'Project') throw new Error('Expected a projected stop')
    expect(projection.order).toMatchObject({
      order: { status: OrderStatus.PartiallyFilled, filledQuantityAtoms: stop.filledQuantityAtoms },
    })
    expect(projection.fill).toBeUndefined()
    const events = makeBrokerEventInterpreter(sql, yield* WriterFence)
    const { eventId } = yield* events.ingest(projection.order)
    return {
      _tag: 'Projected' as const,
      eventId: projection.eventId,
      observedAt: projection.observedAt,
      orderEventId: eventId,
    }
  })

const seedReleaseValuation = (sql: PgClient.PgClient, reconciledAt: string) => {
  const source = fixture.portfolio.brokerState
  const longMarketValueMicros = String(BigInt(source.account.equityMicros) - BigInt(source.account.cashMicros))
  return sql`INSERT INTO valuations(valuation_id,schema_version,account_id,source_hash,cash_micros,
  long_market_value_micros,short_market_value_micros,equity_micros,as_of)
  VALUES (${'f'.repeat(64)},'bayn.paper-valuation.v1',${replayAccountId},${'e'.repeat(64)},
    ${source.account.cashMicros},${longMarketValueMicros},0,
    ${source.account.equityMicros},${reconciledAt}::timestamptz)
  ON CONFLICT DO NOTHING`
}

const closeReceipt = (
  intent: Intent,
  observedAt: string,
  status: BrokerOrderStatus.PartiallyFilled | BrokerOrderStatus.Filled,
): SubmitReceipt => {
  const request = Result.getOrThrow(orderRequestBody(intent))
  const order: SubmitReceipt['order'] = {
    accountId: replayAccountId,
    assetId: 'asset-aapl',
    assetClass: AssetClass.UsEquity,
    brokerOrderId: '33333333-3333-4333-8333-333333333333',
    clientOrderId: intent.clientOrderId,
    symbol: intent.symbol,
    orderClass: OrderClass.Simple,
    orderType: BrokerOrderType.Limit,
    side: BrokerOrderSide.Sell,
    timeInForce: BrokerTimeInForce.Day,
    quantityAtoms: intent.quantityAtoms,
    filledQuantityAtoms: status === BrokerOrderStatus.Filled ? intent.quantityAtoms : '1000000000',
    limitPriceMicros: intent.limitPriceMicros,
    extendedHours: request.extended_hours,
    status,
    createdAt: intent.createdAt,
    ...(status === BrokerOrderStatus.Filled ? { filledAt: observedAt } : {}),
    updatedAt: observedAt,
    observedAt,
  }
  return {
    requestHash: Result.getOrThrow(canonicalHashV1Result(request)),
    order,
    evidence: {
      requestId: 'broker-close',
      status: 200,
      contentHash: Result.getOrThrow(canonicalHashV1Result(order)),
      observedAt,
    },
  }
}

const seedResidualClose = Effect.gen(function* () {
  const { entryDocument } = yield* buildReleaseEntry
  const seeded = yield* seedProtectionReleaseReadback({
    entryDocument,
    partialStopAtoms: '1000000000',
    partialProfitAtoms: '1000000000',
    orderIds: {
      profit: '11111111-1111-4111-8111-111111111111',
      stop: '22222222-2222-4222-8222-222222222222',
    },
  })
  const { sql, obsStore, basis, proof, claimId, readAt, reconciledAt } = seeded
  const notification = pendingStopNotification(seeded, basis.acceptedAt, '1'.repeat(64))
  yield* obsStore.recordNotification(notification)
  yield* obsStore.recordProjection(yield* projectPendingStop(seeded, notification))
  const proofId = yield* recordProtectionReleaseProof(basis, proof, 60_000, claimId)
  if (proofId === undefined) throw new Error('Expected a verified partial stop release')
  yield* seedReleaseValuation(sql, reconciledAt)
  yield* sql`UPDATE simulated_execution_clocks SET observed_at = ${readAt} WHERE account_id = ${replayAccountId}`
  const residual = String(BigInt(basis.protectionIntent.quantityAtoms) - 2_000_000_000n)
  expect(proof.positions.value[0]?.quantityAtoms).toBe(residual)
  return { seeded, residual, reference: { proofId, cycleId: nativeInput.cycleId, checkedAt: proof.checkedAt } }
})

const interveningRaceCases: {
  readonly label: string
  readonly expectedReason: string
  readonly race: (seeded: SeededRelease) => Effect.Effect<void, unknown>
}[] = [
  {
    label: 'late account activity conflict',
    expectedReason: 'frontier-unavailable',
    race: ({ sql, readAt, revision }) =>
      sql`INSERT INTO broker_activity_source_conflicts(
        account_id,source_event_id,conflicting_source_event_hash,transport_event_id,
        source_revision,session_id,request_id,received_at,recorded_at,activity_json)
        VALUES (${replayAccountId},'00000000000000000000000001',${'a'.repeat(64)},${'b'.repeat(64)},
          ${revision},'session-1','request-1',${readAt},${readAt},'{}')`.pipe(Effect.asVoid),
  },
  {
    label: 'poisoned activity coverage',
    expectedReason: 'frontier-unavailable',
    race: ({ sql, readAt, revision }) => {
      const hash = 'c'.repeat(64)
      const cursor = '00000000000000000000000001'
      return sql`INSERT INTO broker_activity_coverage_receipts(
       account_id,transport_event_id,source_revision,session_id,request_id,received_at,
       replay_from_id,replay_until_id,event_count,prefix_hash,range_request_hash,completion_hash,
       observed_event_count,observed_prefix_hash,observed_range_request_hash,observed_completion_hash,status,reason)
       VALUES (${replayAccountId},${hash},${revision},'session-1','request-1',${readAt},
         ${cursor},${cursor},0,${hash},${hash},${hash},1,${hash},${hash},${hash},'POISONED','CATCHUP_CURSOR_MISMATCH')`.pipe(
        Effect.asVoid,
      )
    },
  },
  {
    label: 'trade_updates notification via recordNotification with incomplete frame',
    expectedReason: 'frontier-notifications',
    race: ({ obsStore, readAt, revision }) =>
      obsStore
        .recordNotification({
          _tag: 'TradeUpdate',
          schemaVersion: 'bayn.broker-notification.v1',
          eventId: 'c'.repeat(64),
          receivedAt: readAt,
          frameJson: JSON.stringify({ stream: 'trade_updates', data: { event: 'canceled' } }),
          session: {
            identityHash: '1'.repeat(64),
            accountId: replayAccountId,
            environment: BrokerEnvironment.Sandbox as BrokerEnvironment.Sandbox,
            credentialHash: '2'.repeat(64),
            sessionId: '00000000-0000-4000-8000-000000000002',
            sourceRevision: revision,
            verifiedAt: readAt,
            authenticatedAt: readAt,
            subscribedAt: readAt,
          },
        })
        .pipe(Effect.asVoid),
  },
  {
    label: 'new broker capture bumps quota_generation',
    expectedReason: 'frontier-observation-quota-generation',
    race: ({ sql }) =>
      sql`UPDATE broker_observations SET quota_generation = COALESCE(quota_generation, 0) + 1 WHERE account_id = ${replayAccountId}`.pipe(
        Effect.asVoid,
      ),
  },
  {
    label: 'revision handoff changes observation source_revision',
    expectedReason: 'frontier-observation-source-revision',
    race: ({ sql }) =>
      sql`UPDATE broker_observations SET source_revision = ${'b'.repeat(40)} WHERE account_id = ${replayAccountId}`.pipe(
        Effect.asVoid,
      ),
  },
  {
    label: 'broker_source_events insert alone',
    expectedReason: 'frontier-notifications',
    race: ({ sql, readAt, revision }) =>
      sql`INSERT INTO broker_source_events (account_id, event_id, source_revision, received_at, recorded_at, event_kind)
        VALUES (${replayAccountId}, ${'c'.repeat(64)}, ${revision}, ${readAt}::timestamptz, ${readAt}::timestamptz, 'LEGACY_RECEIPT')`.pipe(
        Effect.asVoid,
      ),
  },
  {
    label: 'projected broker_events order update',
    expectedReason: 'frontier-broker-events',
    race: ({ sql, readAt, intentId, levels, stopBrokerOrderId }) =>
      insertProtectionOrderEvent(
        sql,
        'd'.repeat(64),
        101,
        readAt,
        intentId,
        stopBrokerOrderId,
        '5000000000',
        levels,
        'CANCELED',
      ),
  },
  {
    label: 'newer exact reconciliation',
    expectedReason: 'frontier-reconciliation',
    race: ({ sql, readAt, basis }) => {
      const rec = basis.trigger.evidence.portfolio.brokerState.reconciliation
      return sql`INSERT INTO reconciliations (reconciliation_id, schema_version, account_id, expected_hash, observed_hash,
        content_hash, status, discrepancies, reconciled_at)
        VALUES (${'9'.repeat(64)}, ${rec.schemaVersion}, ${replayAccountId},
          ${rec.expectedHash}, ${rec.observedHash}, ${rec.contentHash}, 'EXACT', '[]'::jsonb, ${readAt})`.pipe(
        Effect.asVoid,
      )
    },
  },
  {
    label: 'authority_state generation and version change (first mismatch beats version)',
    expectedReason: 'frontier-authority-generation',
    race: ({ sql, readAt }) =>
      sql.withTransaction(
        Effect.gen(function* () {
          const nextGeneration = '8'.repeat(64)
          yield* sql`INSERT INTO authority_generations (generation_hash, schema_version, previous_generation_hash, maximum, authority_version, activated_at)
            VALUES (${nextGeneration}, 'bayn.authority-generation-history.v1', ${nativeInput.authorityGenerationHash}, 'OBSERVE', 3, ${readAt})`
          yield* sql`UPDATE authority_state SET generation_hash = ${nextGeneration}, maximum = 'OBSERVE',
            effective = 'OBSERVE', version = version + 1, updated_at = ${readAt} WHERE singleton`
        }),
      ),
  },
  {
    label: 'authority_state version bump',
    expectedReason: 'frontier-authority-version',
    race: ({ sql, readAt }) =>
      sql`UPDATE authority_state SET effective = 'OBSERVE', kill_state = 'ACTIVE', reason = 'test-kill', version = version + 1, updated_at = ${readAt} WHERE singleton`.pipe(
        Effect.asVoid,
      ),
  },
  {
    label: 'concurrent mutation_events start',
    expectedReason: 'frontier-mutations',
    race: ({ sql, readAt, intentId }) =>
      sql`INSERT INTO mutation_events (event_id, schema_version, mutation_id, intent_id, sequence, operation, event_type,
        request_hash, consistency_delay_ms, occurred_at)
        VALUES (${'5'.repeat(64)}, 'bayn.paper-mutation-event.v1', ${'6'.repeat(64)}, ${intentId}, 1, 'SUBMIT',
          'SUBMIT_STARTED', ${'8'.repeat(64)}, 1000, ${readAt})`.pipe(Effect.asVoid),
  },
  {
    label: 'concurrent second protection cancel command (first mismatch beats latest-command)',
    expectedReason: 'frontier-protection-commands',
    race: ({ sql, readAt, intentId, basis }) =>
      sql`INSERT INTO native_protection_cancel_commands (intent_id, account_id, broker_order_id, requested_at, exit_target, reanchor)
        VALUES (${intentId}, ${replayAccountId}, 'protective-tp-child', ${readAt}, ${sql.json(basis.trigger)}, false)`.pipe(
        Effect.asVoid,
      ),
  },
  {
    label: 'unposted broker_fee_accounting violating currentAccountPostingBasis',
    expectedReason: 'frontier-unavailable',
    race: ({ sql, readAt, reconciledAt }) =>
      insertFeeAccounting(sql, replayAccountId, 'unposted-fee-1', reconciledAt.slice(0, 10), readAt, null, '1'),
  },
  {
    label: 'post-reconciled broker_fee_accounting violating currentAccountPostingBasis',
    expectedReason: 'frontier-unavailable',
    race: ({ sql, readAt, reconciledAt }) =>
      insertFeeAccounting(sql, replayAccountId, 'newer-posted-fee-1', reconciledAt.slice(0, 10), readAt, readAt, '1'),
  },
]

describeNativeJevPostgres((postgres) => {
  test.each([
    {
      label: 'UTC .000Z at maxAgeMs - 1 with posted fee and unrelated account',
      observedAt: undefined,
      sessionTimeZone: 'UTC',
      cancelDelayMs: 0,
      delayBeforeRecordMs: 59_999,
      withBenignActivity: true,
    },
    {
      label: 'America/New_York fractional .010Z',
      observedAt: '2026-09-04T14:30:02.010Z',
      sessionTimeZone: 'America/New_York',
      cancelDelayMs: 10,
      delayBeforeRecordMs: 0,
      withBenignActivity: false,
    },
  ])(
    'protection release proof records identical facts, accepts within maxAgeMs, reopens, and replays ($label)',
    async ({ observedAt, sessionTimeZone, cancelDelayMs, delayBeforeRecordMs, withBenignActivity }) => {
      const spans = captureProtectionSpans()
      await postgres.runtime.runPromise(
        Effect.gen(function* () {
          const { sql, basis, proof, claimId } = yield* seedProtectionReleaseReadback({
            ...(observedAt === undefined ? {} : { observedAt }),
            sessionTimeZone,
            cancelDelayMs,
            withBenignActivity,
          })
          if (delayBeforeRecordMs > 0) yield* TestClock.adjust(delayBeforeRecordMs)
          const proofId = yield* recordProtectionReleaseProof(basis, proof, 60_000, claimId)
          expect(proofId).toMatch(/^[a-f0-9]{64}$/)
          expect(spans.last()).toEqual({ 'bayn.protection_release.record.outcome': 'recorded' })
          if (proofId === undefined) throw new Error('Expected recorded proof id')
          expect(
            yield* withCurrentProtectionReleaseProof(
              { proofId, accountId: replayAccountId, cycleId: nativeInput.cycleId },
              60_000,
              (stored) => Effect.succeed(stored.readback),
            ),
          ).toEqual(proof)
          expect(yield* recordProtectionReleaseProof(basis, proof, 60_000, claimId)).toBe(proofId)
          expect(spans.last()).toEqual({ 'bayn.protection_release.record.outcome': 'replayed' })
          expect(yield* sql`SELECT count(*)::int AS count FROM protection_release_proofs`).toEqual([{ count: 1 }])
        }).pipe(Effect.provide(Layer.merge(TestClock.layer(), spans.layer))),
      )
    },
  )

  test('refuses stale, partial, contradictory or overlapping protection readbacks after a cancel receipt', async () => {
    await postgres.runtime.runPromise(
      Effect.gen(function* () {
        const { basis, proof, readMock, stopBrokerOrderId, reconciledAt, readMs } =
          yield* seedProtectionReleaseReadback()
        const { root, account, positions } = proof
        const legs = root.value.legs
        if (legs === undefined) throw new Error('Expected bracket legs')
        const rejected = (changes: Partial<typeof readMock>) =>
          readProtectionRelease({ ...readMock, ...changes }, basis, 60_000).pipe(Effect.map((result) => result._tag))
        for (const patch of [
          { status: BrokerOrderStatus.PartiallyFilled },
          { status: BrokerOrderStatus.PendingCancel },
          { filledQuantityAtoms: '1000000' },
          { observedAt: reconciledAt },
          { canceledAt: reconciledAt },
          { canceledAt: utcInstantFromEpochMillis(readMs + 500) },
          { updatedAt: utcInstantFromEpochMillis(readMs + 500) },
          { quantityAtoms: '100000000' },
        ]) {
          const value = {
            ...root.value,
            legs: legs.map((leg) => (leg.brokerOrderId === stopBrokerOrderId ? { ...leg, ...patch } : leg)),
          }
          expect([patch, yield* rejected({ orderByClientId: () => Effect.succeed({ ...root, value }) })]).toEqual([
            patch,
            'Unproven',
          ])
        }
        expect(
          yield* rejected({
            account: Effect.succeed({ ...account, value: { ...account.value, observedAt: reconciledAt } }),
          }),
        ).toBe('Unproven')
        expect(
          yield* rejected({
            positions: Effect.succeed({
              ...positions,
              value: positions.value.map((p) => ({ ...p, observedAt: reconciledAt })),
            }),
          }),
        ).toBe('Unproven')
        expect(
          yield* rejected({
            orders: () =>
              Effect.succeed({ evidence: root.evidence, value: [{ ...root.value, status: BrokerOrderStatus.New }] }),
          }),
        ).toBe('Unproven')
      }).pipe(Effect.provide(TestClock.layer())),
    )
  })

  test.each([
    { scenario: 'lost acknowledgement', expected: MutationEventType.SubmitUnknown },
    { scenario: 'process crash', expected: MutationEventType.SubmitStarted },
    { scenario: 'partial close fill', expected: MutationEventType.SubmitAccepted },
  ])(
    'crossed fills submit one residual close and recover by client ID after $scenario',
    async ({ scenario, expected }) => {
      const sent: Intent[] = []
      const { reference, latest, intent } = await postgres.runtime.runPromise(
        Effect.gen(function* () {
          const { reference, residual } = yield* seedResidualClose
          const dispatch = yield* releaseDispatcher((request) =>
            Effect.gen(function* () {
              sent.push(request)
              if (scenario === 'process crash') return yield* Effect.die('simulated process crash after transmission')
              if (scenario === 'lost acknowledgement')
                return yield* unknownOutcome({ operation: MutationOperation.Submit, message: scenario })
              yield* TestClock.adjust(10)
              return closeReceipt(request, yield* currentUtcInstant, BrokerOrderStatus.PartiallyFilled)
            }),
          )
          if (scenario === 'process crash') {
            const exit = yield* Effect.exit(dispatch(reference))
            if (Exit.isSuccess(exit)) throw new Error('Expected interruption after submission')
            expect(Cause.pretty(exit.cause)).toContain('simulated process crash after transmission')
          } else if (scenario === 'lost acknowledgement') {
            expect(yield* Effect.flip(dispatch(reference))).toMatchObject({
              failure: 'operational',
              cause: {
                _tag: 'UnresolvedMutationIntentError',
                action: 'SUBMIT',
                event: { eventType: MutationEventType.SubmitUnknown },
              },
            })
          } else {
            expect(yield* dispatch(reference)).toMatchObject({ _tag: 'PostMutationReconciliation' })
          }
          expect(sent).toHaveLength(1)
          const intent = sent[0]!
          expect(intent).toMatchObject({
            symbol: 'AAPL',
            side: OrderSide.Sell,
            orderType: OrderType.Limit,
            timeInForce: TimeInForce.Day,
            quantityAtoms: residual,
            state: IntentState.IoStarted,
          })
          const latest = yield* (yield* MutationStore).latest(intent.intentId, MutationOperation.Submit)
          if (!latest) throw new Error('Expected a durable close mutation')
          const request = Result.getOrThrow(orderRequestBody(intent))
          expect(request.qty).toBe(quantityToDecimal(BigInt(residual)))
          expect(latest.requestHash).toBe(Result.getOrThrow(canonicalHashV1Result(request)))
          expect(latest.eventType).toBe(expected)
          return { reference, latest, intent }
        }).pipe(withReleaseProviders),
      )

      await postgres.restartRuntime()
      await postgres.runtime.runPromise(
        Effect.gen(function* () {
          const mutations = yield* MutationStore
          const submitLeaseExpiresAt =
            mutations.readSubmitLease === undefined ? undefined : yield* mutations.readSubmitLease(intent.intentId)
          if (scenario === 'process crash') {
            if (submitLeaseExpiresAt === undefined) throw new Error('Expected durable submit lease after process crash')
            expect(Date.parse(submitLeaseExpiresAt)).toBeGreaterThanOrEqual(
              Date.parse(latest.occurredAt) + defaultSubmitLeaseDurationMs - 1_000,
            )
          } else {
            expect(submitLeaseExpiresAt).toBeUndefined()
          }
          const eligible = Math.max(
            Date.parse(latest.occurredAt) + latest.consistencyDelayMs,
            submitLeaseExpiresAt === undefined ? 0 : Date.parse(submitLeaseExpiresAt),
          )
          yield* TestClock.setTime(eligible - 1)
          const observedAt = utcInstantFromEpochMillis(eligible)
          const sql = yield* PgClient.PgClient
          yield* sql`UPDATE simulated_execution_clocks SET observed_at = ${observedAt} WHERE account_id = ${replayAccountId}`
          const dispatch = yield* releaseDispatcher(() => Effect.die('Duplicate residual submit'))
          expect(yield* dispatch(reference)).toBeUndefined()
          const lookups: string[] = []
          const recoverSubmit = recover(intent.intentId, MutationOperation.Submit).pipe(
            Effect.provideService(BrokerRead, {
              ...(yield* BrokerRead),
              orderByClientId: (id) =>
                Effect.sync(() => {
                  lookups.push(id)
                  const { order, evidence } = closeReceipt(intent, observedAt, BrokerOrderStatus.Filled)
                  return { value: order, evidence }
                }),
            }),
          )
          expect(yield* Effect.flip(recoverSubmit)).toMatchObject({
            failure: ExecutionFailure.RecoveryTooEarly,
            eligibleAt: observedAt,
          })
          expect(lookups).toEqual([])
          yield* TestClock.setTime(eligible)
          const found = yield* recoverSubmit
          expect(found.eventType).toBe(MutationEventType.RecoveryFound)
          expect(yield* recoverSubmit).toEqual(found)
          expect(lookups).toEqual([intent.clientOrderId])
          expect(Option.getOrThrow(yield* (yield* IntentStore).read(intent.intentId)).intent).toMatchObject({
            state: IntentState.Terminal,
            terminalOutcome: TerminalOutcome.Filled,
          })
          expect(yield* dispatch(reference)).toBeUndefined()
          expect(sent).toHaveLength(1)
        }).pipe(withReleaseProviders),
      )
    },
  )

  test.each(['partial_fill', 'pending_cancel'])(
    'a changed cumulative stop fill in %s after admission prevents residual transmission',
    async (event) => {
      const ingress = postgres.makeAdditionalRuntime()
      try {
        await postgres.runtime.runPromise(
          Effect.gen(function* () {
            const { seeded, reference } = yield* seedResidualClose
            const { stopBrokerOrderId, revision, levels } = seeded
            const notification = makeBracketNotification(seeded)(
              '2'.repeat(64),
              event,
              stopBrokerOrderId,
              {
                group_role: 'stop_loss',
                group_id: '55555555-5555-4555-8555-555555555555',
                status: event === 'partial_fill' ? 'partially_filled' : event,
                filled_qty: '2',
              },
              event === 'partial_fill'
                ? {
                    execution_id: '66666666-6666-4666-8666-666666666666',
                    price: microsToAlpacaDecimal(BigInt(levels.stopLimitPriceMicros)),
                    qty: '1',
                  }
                : {},
            )
            const stop = yield* seeded.obsStore.readProtectionOrder(stopBrokerOrderId, 'stop-client')
            const projected = projectBrokerTradeUpdate(
              notification,
              yield* readIntentBindings(seeded.sql, replayAccountId),
              stop,
            )
            if (projected._tag !== 'Project') throw new Error('Expected a valid late trade update')
            expect(projected.fill !== undefined).toBe(event === 'partial_fill')

            // Ingress commits on a separate connection while the final asset read is in flight.
            const arrive = Effect.promise(() =>
              ingress.runPromise(
                Effect.gen(function* () {
                  const sql = yield* PgClient.PgClient
                  const [start] = yield* sql`SELECT event_type FROM mutation_events ORDER BY sequence DESC LIMIT 1`
                  expect(start?.['event_type']).toBe(MutationEventType.SubmitStarted)
                  const store = makeBrokerObservationStore(
                    sql,
                    replayAccountId,
                    revision,
                    60_000,
                    valkeyFixture().cache,
                  )
                  yield* store.recordNotification(notification)
                }),
              ),
            )
            const dispatch = yield* releaseDispatcher(() => Effect.die('Transmitted a stale close'), arrive)
            const outcome = yield* dispatch(reference)
            if (outcome?._tag !== 'PostMutationReconciliation') throw new Error('Expected a recorded denial')
            const latest = yield* (yield* MutationStore).latest(outcome.logContext.intentId, MutationOperation.Submit)
            expect(latest).toMatchObject({
              eventType: MutationEventType.SubmitDenied,
              denialReason: SubmissionDenialReason.BrokerStateStale,
            })
            expect(yield* dispatch(reference)).toBeUndefined()
          }).pipe(withReleaseProviders),
        )
      } finally {
        await ingress.dispose()
      }
    },
  )

  test('a projected pending_cancel on a partial stop preserves the verified release but cannot prove it', async () => {
    await postgres.runtime.runPromise(
      Effect.gen(function* () {
        const seeded = yield* seedProtectionReleaseReadback({
          partialStopAtoms: '1000000000',
          orderIds: {
            profit: '11111111-1111-4111-8111-111111111111',
            stop: '22222222-2222-4222-8222-222222222222',
          },
        })
        const { obsStore, basis, proof, claimId, readMock, stopBrokerOrderId } = seeded
        const proofId = yield* recordProtectionReleaseProof(basis, proof, 60_000, claimId)
        if (!proofId) throw new Error('Expected proof of the terminal stop and sibling')
        const reopen = withCurrentProtectionReleaseProof(
          { proofId, accountId: replayAccountId, cycleId: nativeInput.cycleId },
          60_000,
          (stored) => Effect.succeed(stored.readback),
        )
        const notification = pendingStopNotification(seeded, basis.acceptedAt, '1'.repeat(64))
        yield* obsStore.recordNotification(notification)
        expect(yield* reopen).toEqual(proof)
        const receipt = yield* projectPendingStop(seeded, notification)
        expect(yield* reopen).toBeUndefined()
        yield* obsStore.recordProjection(receipt)
        const freshBasis = yield* readProtectionReleaseBasis(replayAccountId, nativeInput.cycleId)
        expect(freshBasis).toBeDefined()
        expect(yield* reopen).toEqual(proof)
        const pending = {
          ...proof.root,
          value: {
            ...proof.root.value,
            legs: proof.root.value.legs!.map((leg) => {
              if (leg.brokerOrderId !== stopBrokerOrderId) return leg
              const { canceledAt: _, ...order } = leg
              return { ...order, status: BrokerOrderStatus.PendingCancel }
            }),
          },
        }
        const result = yield* readProtectionRelease(
          { ...readMock, orderByClientId: () => Effect.succeed(pending) },
          basis,
          60_000,
        )
        expect(result._tag).toBe('Unproven')

        const later = utcInstantFromEpochMillis(seeded.readMs + 1)
        yield* TestClock.setTime(Date.parse(later))
        yield* obsStore.recordNotification(pendingStopNotification(seeded, later, '2'.repeat(64), basis.acceptedAt))
        expect(yield* reopen).toEqual(proof)
        const newer = seeded.readAt.replace('Z', '000001Z')
        yield* obsStore.recordNotification(pendingStopNotification(seeded, later, '3'.repeat(64), newer))
        expect(yield* reopen).toBeUndefined()
      }).pipe(Effect.provide(TestClock.layer())),
    )
  })

  test('a partial stop needs post-request cancellation evidence and the same posted fills even on the fast path', async () => {
    await postgres.runtime.runPromise(
      Effect.gen(function* () {
        const filledQuantityAtoms = '1000000000'
        const { basis, proof, readMock, stopBrokerOrderId } = yield* seedProtectionReleaseReadback({
          partialStopAtoms: filledQuantityAtoms,
        })
        const legs = proof.root.value.legs
        if (!legs) throw new Error('Expected managed bracket')
        const verify = (
          cancel: { readonly canceledAt?: string; readonly updatedAt?: string },
          filled = filledQuantityAtoms,
        ) =>
          readProtectionRelease(
            {
              ...readMock,
              orderByClientId: () =>
                Effect.succeed({
                  ...proof.root,
                  value: {
                    ...proof.root.value,
                    legs: legs.map((leg) => {
                      if (leg.brokerOrderId !== stopBrokerOrderId) return leg
                      const { canceledAt: _, ...order } = leg
                      return { ...order, filledQuantityAtoms: filled, ...cancel }
                    }),
                  },
                }),
            },
            basis,
            60_000,
          ).pipe(Effect.map((result) => result._tag))
        expect(yield* verify({})).toBe('Unproven')
        expect(
          yield* verify({ updatedAt: basis.trigger.evidence.portfolio.brokerState.reconciliation.reconciledAt }),
        ).toBe('Unproven')
        expect(yield* verify({ canceledAt: basis.acceptedAt }, '2000000000')).toBe('Unproven')
        expect(yield* verify({ canceledAt: basis.acceptedAt })).toBe('VerifiedProtectionRelease')
        expect(yield* verify({ updatedAt: basis.acceptedAt })).toBe('VerifiedProtectionRelease')
      }).pipe(Effect.provide(TestClock.layer())),
    )
  })

  test.each(['TRD', 'FEE', 'BUST'])(
    'protection frontier rechecks %s activity before reading or reusing the proof',
    async (kind) => {
      await postgres.runtime.runPromise(
        Effect.gen(function* () {
          const { sql, basis, proof, claimId, readAt, revision } = yield* seedProtectionReleaseReadback()
          const proofId = yield* recordProtectionReleaseProof(basis, proof, 60_000, claimId)
          if (proofId === undefined) throw new Error('Unrecorded release')
          const reopen = withCurrentProtectionReleaseProof(
            { proofId, accountId: replayAccountId, cycleId: nativeInput.cycleId },
            60_000,
            (stored) => Effect.succeed(stored.readback),
          )
          expect(yield* reopen).toEqual(proof)
          const activity = (account: string) => sql`INSERT INTO broker_activity_events(
         account_id,source_event_id,transport_event_id,source_event_hash,source_revision,ref_id,activity_type,
         session_id,request_id,received_at,recorded_at,activity_json)
         VALUES (${account},'00000000000000000000000001',${'1'.repeat(64)},${'2'.repeat(64)},${revision},
          '00000000-0000-4000-8000-000000000001',${kind},'session-1','request-1',${readAt},${readAt},'{}')`
          yield* activity('unrelated-account')
          expect(yield* reopen).toEqual(proof)
          yield* activity(replayAccountId)
          expect(yield* readProtectionReleaseBasis(replayAccountId, nativeInput.cycleId)).toBeUndefined()
          expect(yield* reopen).toBeUndefined()
        }).pipe(Effect.provide(TestClock.layer())),
      )
    },
  )

  test.each(['pending', 'different', 'fill', 'matching', 'unrelated'])(
    'protection frontier binds the one notification to a fill-free cancel projection: %s',
    async (kind) => {
      await postgres.runtime.runPromise(
        Effect.gen(function* () {
          const { sql, readAt, revision } = yield* seedProtectionReleaseReadback({
            earlyCancellation: kind !== 'unrelated',
          })
          yield* sql`INSERT INTO broker_source_events (account_id,event_id,source_revision,received_at,recorded_at,event_kind,session_id,notification)
        VALUES (${replayAccountId},${'e'.repeat(64)},${revision},${readAt},${readAt},'TradeUpdate','session-1','{}'::jsonb)`
          if (kind !== 'pending' && kind !== 'unrelated') {
            yield* sql`INSERT INTO broker_source_event_projections(account_id,event_id,source_revision,outcome,order_event_id,fill_event_id,observed_at)
          VALUES (${replayAccountId},${'e'.repeat(64)},${revision},'PROJECTED',${(kind === 'different' ? 'f' : 'a').repeat(64)},
              ${kind === 'fill' ? '2'.repeat(64) : null},${readAt})`
          }
          const value = yield* readProtectionReleaseBasis(replayAccountId, nativeInput.cycleId)
          if (kind === 'matching') expect(value?.frontier.observationSourceRevision).toBe(revision)
          else expect(value).toBeUndefined()
        }).pipe(Effect.provide(TestClock.layer())),
      )
    },
  )

  test.each([1, 2, 3] as const)(
    'reopens only the released symbol with %i independently verified retained brackets',
    async (retainedCount) => {
      await postgres.runtime.runPromise(
        Effect.gen(function* () {
          const { sql, basis, readMock, proof, claimId, readAt, reconciledAt } = yield* seedProtectionReleaseReadback({
            heldStop: true,
            retainedCount,
            earlyCancellation: true,
          })
          const proofId = yield* recordProtectionReleaseProof(basis, proof, 60_000, claimId)
          if (proofId === undefined) throw new Error('Expected a current proof')
          const equity = basis.trigger.evidence.portfolio.brokerState.account.equityMicros
          yield* sql`INSERT INTO valuations(valuation_id,schema_version,account_id,source_hash,cash_micros,
          long_market_value_micros,short_market_value_micros,equity_micros,as_of)
          VALUES (${'6'.repeat(64)},'bayn.paper-valuation.v1',${replayAccountId},${'5'.repeat(64)},${equity},0,0,${equity},${reconciledAt})`
          const close = (yield* readCurrentProtectionClose(
            { proofId, cycleId: nativeInput.cycleId, checkedAt: proof.checkedAt },
            replayAccountId,
            60_000,
          ))?.protectionClose
          if (close === undefined) throw new Error('Expected a protection close')
          const book = basis.trigger.evidence.portfolio.brokerState
          expect(close.symbol).toBe('AAPL')
          expect(close.retainedBrackets?.map((entry) => entry.symbol)).toEqual(
            ['AMZN', 'NVDA', 'QQQ'].slice(0, retainedCount),
          )
          expect(proof.openOrders.value.map((order) => order.status)).toEqual([
            ...Array.from({ length: retainedCount }, () => BrokerOrderStatus.New),
            ...Array.from({ length: retainedCount }, () => BrokerOrderStatus.Held),
          ])
          const roots: string[] = []
          const direct: string[] = []
          const verified = yield* readProtectionRelease(
            {
              ...readMock,
              orderByClientId: (id) => {
                roots.push(id)
                return readMock.orderByClientId(id)
              },
              orderById: (id) => {
                direct.push(id)
                return readMock.orderById(id)
              },
            },
            basis,
            60_000,
          )
          expect(verified).toEqual(proof)
          expect(new Set(roots).size).toBe(retainedCount + 1)
          expect(new Set(direct).size).toBe(retainedCount)
          expect(roots.length + direct.length + 3).toBe(4 + 2 * retainedCount)
          const last = close.retainedBrackets?.at(-1)
          if (last === undefined) throw new Error('Expected retained protection')
          for (const changed of [
            {
              ...book,
              positions: book.positions.map((p) => (p.symbol === last.symbol ? { ...p, quantityAtoms: '1' } : p)),
            },
            {
              ...book,
              orders: book.orders.map((o) =>
                o.brokerOrderId === last.orderIds[1] ? { ...o, status: OrderStatus.PartiallyFilled } : o,
              ),
            },
          ])
            expect(matchesProtectionCloseBook(close, changed, nativeInput.cycleId, readAt, 60_000)).toBe(false)
          const lastIntent = basis.retainedIntents.at(-1)
          if (lastIntent === undefined) throw new Error('Missing retained intent')
          const source = yield* readMock.orderByClientId(lastIntent.clientOrderId)
          const contradictoryTimes = [
            { failedAt: reconciledAt },
            { expiredAt: reconciledAt },
            { replacedAt: reconciledAt },
          ]
          for (const root of [source, proof.root]) {
            for (const change of [...contradictoryTimes, { canceledAt: reconciledAt }]) {
              const result = yield* readProtectionRelease(
                {
                  ...readMock,
                  orderByClientId: (id) =>
                    id === root.value.clientOrderId
                      ? Effect.succeed({ ...root, value: { ...root.value, ...change } })
                      : readMock.orderByClientId(id),
                },
                basis,
                60_000,
              )
              expect(result._tag).toBe('Unproven')
            }
          }
          for (const legChange of [
            { replacedBy: 'replacement' },
            { filledQuantityAtoms: '1' },
            { filledAt: reconciledAt },
            { filledAveragePriceMicros: '1' },
            ...contradictoryTimes,
            { accountId: 'foreign' },
          ]) {
            const rejected = yield* readProtectionRelease(
              {
                ...readMock,
                orderByClientId: (id) =>
                  id !== lastIntent.clientOrderId
                    ? readMock.orderByClientId(id)
                    : Effect.succeed({
                        ...source,
                        value: {
                          ...source.value,
                          legs: (source.value.legs ?? []).map((leg) => ({ ...leg, ...legChange })),
                        },
                      }),
              },
              basis,
              60_000,
            )
            expect(rejected).toEqual({ _tag: 'Unproven', reason: 'broker-group' })
          }
          // Disjointness must hold even if the supplied book repeats the same bad identity as the nested read.
          const leaked = proof.root.value.legs?.[0]
          const original = source.value.legs?.[0]
          if (leaked === undefined || original === undefined) throw new Error('Missing protection child')
          for (const change of [{ brokerOrderId: leaked.brokerOrderId }, { clientOrderId: leaked.clientOrderId }]) {
            const replace = <T extends { readonly brokerOrderId: string }>(o: T) =>
              o.brokerOrderId === original.brokerOrderId ? { ...o, ...change } : o
            const portfolio = basis.trigger.evidence.portfolio
            const changed = {
              ...portfolio,
              brokerState: { ...book, orders: book.orders.map((order) => replace(order)) },
            }
            const result = yield* readProtectionRelease(
              {
                ...readMock,
                orderByClientId: (id) =>
                  id === lastIntent.clientOrderId
                    ? Effect.succeed({
                        ...source,
                        value: { ...source.value, legs: (source.value.legs ?? []).map((order) => replace(order)) },
                      })
                    : readMock.orderByClientId(id),
              },
              { ...basis, trigger: { ...basis.trigger, evidence: { ...basis.trigger.evidence, portfolio: changed } } },
              60_000,
            )
            expect(result).toEqual({ _tag: 'Unproven', reason: 'broker-group' })
          }
          if (retainedCount > 1) {
            const duplicate = { ...close, retainedBrackets: Array.from({ length: retainedCount }, () => last) }
            expect(matchesProtectionCloseBook(duplicate, book, nativeInput.cycleId, readAt, 60_000)).toBe(false)
          }
          expect(matchesProtectionCloseBook(close, book, nativeInput.cycleId, readAt, 60_000)).toBe(true)
          expect(
            matchesProtectionCloseBook(
              close,
              { ...book, orders: book.orders.filter((o) => o.status !== OrderStatus.Pending) },
              nativeInput.cycleId,
              readAt,
              60_000,
            ),
          ).toBe(false)
          const stop = proof.openOrders.value.find(
            (order) => order.status === BrokerOrderStatus.Held && order.symbol === last.symbol,
          )
          if (stop === undefined) throw new Error('Expected held stop')
          const changed = yield* readProtectionRelease(
            {
              ...readMock,
              orderById: (id) =>
                id !== stop.brokerOrderId
                  ? readMock.orderById(id)
                  : Effect.succeed({
                      evidence: proof.openOrders.evidence,
                      value: { ...stop, status: BrokerOrderStatus.Canceled },
                    }),
            },
            basis,
            60_000,
          ).pipe(Effect.result)
          expect(Result.isFailure(changed)).toBe(true)
        }).pipe(Effect.provide(TestClock.layer())),
      )
    },
  )

  test.each([
    'matching',
    'before stream',
    'early stop',
    'wrong parent',
    'wrong quantity',
    'changed fill',
    'duplicate',
    'unprojected',
    'fill event',
  ])('matches a held stop and its broker-canceled profit sibling against the exact bracket (%s)', async (kind) => {
    await postgres.runtime.runPromise(
      Effect.gen(function* () {
        const {
          sql,
          readMs,
          revision,
          proof,
          claimId,
          levels,
          intentId,
          profitBrokerOrderId,
          stopBrokerOrderId,
          basis,
        } = yield* seedProtectionReleaseReadback({ heldStop: true, earlyCancellation: kind !== 'before stream' })
        const early = kind === 'early stop' || kind === 'before stream'
        const acceptedMs = Date.parse(basis.acceptedAt)
        const readAt = utcInstantFromEpochMillis(
          early ? acceptedMs + 176 : kind === 'matching' ? acceptedMs + 100 : readMs,
        )
        if (early || kind === 'matching') yield* TestClock.setTime(acceptedMs + (kind === 'before stream' ? 0 : 55))
        const parent = proof.root.value.brokerOrderId
        const second = insertProtectionOrderEvent(
          sql,
          'b'.repeat(64),
          102,
          readAt,
          intentId,
          kind === 'duplicate' ? stopBrokerOrderId : profitBrokerOrderId,
          kind === 'wrong quantity' ? '1000000000' : basis.protectionIntent.quantityAtoms!,
          levels,
          'CANCELED',
          {
            parent: kind === 'wrong parent' ? 'other' : parent,
            filled: kind === 'changed fill' ? '1000000' : '0',
            ...(kind === 'duplicate' ? {} : { profitPrice: levels.profitLimitPriceMicros }),
          },
        )
        const project = (notification: string, event: string, at = readAt) =>
          Effect.gen(function* () {
            yield* sql`INSERT INTO broker_source_events (account_id,event_id,source_revision,received_at,recorded_at,event_kind,session_id,notification)
              VALUES (${replayAccountId},${notification.repeat(64)},${revision},${at},${at},'TradeUpdate','session-1','{}'::jsonb)`
            if (event === 'b' && kind === 'unprojected') return
            yield* sql`INSERT INTO broker_source_event_projections(account_id,event_id,source_revision,outcome,order_event_id,fill_event_id,observed_at)
              VALUES (${replayAccountId},${notification.repeat(64)},${revision},'PROJECTED',${event.repeat(64)},
                ${event === 'b' && kind === 'fill event' ? '2'.repeat(64) : null},${at})`
          })
        const firstAt = utcInstantFromEpochMillis(acceptedMs + 50)
        if (kind !== 'before stream') yield* project('e', 'a', firstAt)
        const sibling = second.pipe(Effect.andThen(project('f', 'b')))
        const clock = yield* TestClock.testClockWith(Effect.succeed)
        let waits = 0
        const probe = (maximumAgeMs: number) =>
          readProtectionReleaseBasis(replayAccountId, nativeInput.cycleId, {
            coalescingDelayMs: 100,
            maximumReadMs: 1_800,
            maximumAgeMs,
          }).pipe(
            Effect.provideService(Clock.Clock, {
              currentTimeMillis: clock.currentTimeMillis,
              currentTimeMillisUnsafe: () => clock.currentTimeMillisUnsafe(),
              currentTimeNanos: clock.currentTimeNanos,
              currentTimeNanosUnsafe: () => clock.currentTimeNanosUnsafe(),
              monotonicTimeNanos: clock.monotonicTimeNanos,
              monotonicTimeNanosUnsafe: () => clock.monotonicTimeNanosUnsafe(),
              sleep: (delay) =>
                Effect.gen(function* () {
                  waits++
                  yield* clock.adjust(delay)
                  if (early && (yield* Clock.currentTimeMillis) < acceptedMs + 176) return
                  if (kind === 'before stream') {
                    yield* insertProtectionOrderEvent(
                      sql,
                      'a'.repeat(64),
                      101,
                      firstAt,
                      intentId,
                      stopBrokerOrderId,
                      basis.protectionIntent.quantityAtoms!,
                      levels,
                      'CANCELED',
                      { parent, filled: '0' },
                    ).pipe(Effect.orDie)
                    yield* project('e', 'a', firstAt).pipe(Effect.orDie)
                  }
                  yield* sibling.pipe(Effect.orDie)
                }),
            }),
          )
        const valid = kind === 'matching' || kind === 'duplicate' || early
        if (valid) {
          if (kind !== 'duplicate') {
            yield* probe(1_900)
            expect(waits).toBe(0)
          }
          if (early) {
            // Simulate a late child-2 arriving 176ms after acceptance (past the 100ms probe wait)
            // — proof recording and reopening MUST still succeed with no extra sleep stall.
            yield* TestClock.setTime(acceptedMs + 176)
            if (kind === 'before stream') {
              yield* insertProtectionOrderEvent(
                sql,
                'a'.repeat(64),
                101,
                firstAt,
                intentId,
                stopBrokerOrderId,
                basis.protectionIntent.quantityAtoms!,
                levels,
                'CANCELED',
                { parent, filled: '0' },
              )
              yield* project('e', 'a', firstAt)
            }
            yield* sibling
          } else if (kind === 'duplicate') {
            // An idempotent duplicate fill-free cancel for the same leg does not stall or invalidate the proof.
            yield* sibling
            expect((yield* probe(60_000))?.frontier.observationSourceRevision).toBe(revision)
            expect(waits).toBe(0)
          } else {
            expect((yield* probe(60_000))?.frontier.observationSourceRevision).toBe(revision)
            expect(waits).toBe(1)
          }
        } else yield* sibling
        const paired = yield* probe(60_000)
        expect(waits).toBe(kind === 'matching' ? 1 : 0)
        if (!valid) {
          expect(paired).toBeUndefined()
          return
        }
        if (paired === undefined) throw new Error('Expected both exact projected cancels to allow a readback')
        if (early || kind === 'matching') yield* TestClock.setTime(readMs)
        const proofId = yield* recordProtectionReleaseProof(paired, proof, 60_000, claimId)
        if (proofId === undefined) throw new Error('Expected a current proof')
        const reopen = withCurrentProtectionReleaseProof(
          { proofId, accountId: replayAccountId, cycleId: nativeInput.cycleId },
          60_000,
          (stored) => Effect.succeed(stored.readback),
        )
        expect(yield* reopen).toEqual(proof)
        yield* insertProtectionOrderEvent(
          sql,
          'c'.repeat(64),
          103,
          utcInstantFromEpochMillis(Date.parse(readAt) + 1),
          intentId,
          profitBrokerOrderId,
          basis.protectionIntent.quantityAtoms!,
          levels,
          'CANCELED',
          { parent, filled: '1000000', profitPrice: levels.profitLimitPriceMicros },
        )
        expect(yield* reopen).toBeUndefined()
        expect(yield* readProtectionReleaseBasis(replayAccountId, nativeInput.cycleId)).toBeUndefined()
      }).pipe(Effect.provide(TestClock.layer())),
    )
  })

  test('checks a stop cancellation that arrived before the release read and still fences any later conflicting event', async () => {
    await postgres.runtime.runPromise(
      Effect.gen(function* () {
        const { sql, basis, proof, claimId, readAt, levels, intentId, stopBrokerOrderId, revision } =
          yield* seedProtectionReleaseReadback({ earlyCancellation: true })
        expect(basis.frontier.observationSourceRevision).toBe(revision)
        const proofId = yield* recordProtectionReleaseProof(basis, proof, 60_000, claimId)
        if (proofId === undefined) throw new Error('Unrecorded release')
        const reopen = withCurrentProtectionReleaseProof(
          { proofId, accountId: replayAccountId, cycleId: nativeInput.cycleId },
          60_000,
          (stored) => Effect.succeed(stored.readback),
        )
        expect(yield* reopen).toEqual(proof)
        const parent = proof.root.value.brokerOrderId
        // A duplicate identical fill-free CANCELED event is idempotent and must not stall the close.
        yield* insertProtectionOrderEvent(
          sql,
          'b'.repeat(64),
          102,
          readAt,
          intentId,
          stopBrokerOrderId,
          basis.protectionIntent.quantityAtoms!,
          levels,
          'CANCELED',
          { parent, filled: '0' },
        )
        expect(yield* reopen).toEqual(proof)
        expect(yield* readProtectionReleaseBasis(replayAccountId, nativeInput.cycleId)).toBeDefined()
        // Any fill or non-canceled state change immediately invalidates the proof.
        yield* insertProtectionOrderEvent(
          sql,
          'c'.repeat(64),
          103,
          utcInstantFromEpochMillis(Date.parse(readAt) + 1),
          intentId,
          stopBrokerOrderId,
          basis.protectionIntent.quantityAtoms!,
          levels,
          'CANCELED',
          { parent, filled: '1000000' },
        )
        expect(yield* reopen).toBeUndefined()
        expect(yield* readProtectionReleaseBasis(replayAccountId, nativeInput.cycleId)).toBeUndefined()
      }).pipe(Effect.provide(TestClock.layer())),
    )
  })

  test('readProtectionRelease rejects non-canceled sibling transitions, stale partial sibling cancels, and mismatched openOrders', async () => {
    await postgres.runtime.runPromise(
      Effect.gen(function* () {
        const { basis, proof, readMock, profitBrokerOrderId, stopBrokerOrderId } =
          yield* seedProtectionReleaseReadback()
        const legs = proof.root.value.legs
        if (legs === undefined) throw new Error('Expected bracket legs')

        // Sibling profit leg remaining New or transitioning to Filled must fail closed.
        for (const badStatus of [BrokerOrderStatus.New, BrokerOrderStatus.Filled]) {
          const outcome = yield* readProtectionRelease(
            {
              ...readMock,
              orderByClientId: () =>
                Effect.succeed({
                  ...proof.root,
                  value: {
                    ...proof.root.value,
                    legs: legs.map((leg) =>
                      leg.brokerOrderId === profitBrokerOrderId ? { ...leg, status: badStatus } : leg,
                    ),
                  },
                }),
            },
            basis,
            60_000,
          )
          expect(outcome._tag).toBe('Unproven')
          if (outcome._tag === 'Unproven') expect(outcome.reason).toBe('changed-group')
        }

        // Partially filled sibling leg missing post-request cancel timestamp must fail closed.
        const portfolio = basis.trigger.evidence.portfolio
        const state = portfolio.brokerState
        const position = state.positions[0]
        if (portfolio.purpose !== JevPurpose.Manage || position === undefined) throw new Error('Expected position')
        const partialQty = '1000000000'
        const remainingQty = String(BigInt(position.quantityAtoms) - BigInt(partialQty))
        const remainingPos = {
          quantityAtoms: remainingQty,
          costBasisMicros: String(
            (BigInt(position.costBasisMicros) * BigInt(remainingQty)) / BigInt(position.quantityAtoms),
          ),
        }
        const partialBasis = {
          ...basis,
          postedFills: [
            ...basis.postedFills,
            { orderId: profitBrokerOrderId, filledQuantityAtoms: partialQty, signedQuantityAtoms: '-' + partialQty },
          ],
          trigger: {
            ...basis.trigger,
            evidence: {
              ...basis.trigger.evidence,
              portfolio: {
                ...portfolio,
                brokerState: {
                  ...state,
                  positions: state.positions.map((p) => ({ ...p, ...remainingPos })),
                  orders: state.orders.map((o) =>
                    o.brokerOrderId === profitBrokerOrderId
                      ? { ...o, filledQuantityAtoms: partialQty, status: OrderStatus.PartiallyFilled }
                      : o,
                  ),
                },
              },
            },
          },
        }
        const checkPartialSibling = (cancel: { readonly canceledAt?: string; readonly updatedAt?: string }) =>
          readProtectionRelease(
            {
              ...readMock,
              positions: Effect.succeed({
                ...proof.positions,
                value: proof.positions.value.map((p) => ({ ...p, ...remainingPos })),
              }),
              orderByClientId: () =>
                Effect.succeed({
                  ...proof.root,
                  value: {
                    ...proof.root.value,
                    legs: legs.map((leg) =>
                      leg.brokerOrderId === profitBrokerOrderId
                        ? { ...leg, filledQuantityAtoms: partialQty, ...cancel }
                        : leg.brokerOrderId === stopBrokerOrderId
                          ? { ...leg, canceledAt: basis.acceptedAt }
                          : leg,
                    ),
                  },
                }),
            },
            partialBasis,
            60_000,
          )
        expect((yield* checkPartialSibling({}))._tag).toBe('Unproven')
        expect((yield* checkPartialSibling({ updatedAt: state.reconciliation.reconciledAt }))._tag).toBe('Unproven')
        expect((yield* checkPartialSibling({ canceledAt: basis.acceptedAt }))._tag).toBe('VerifiedProtectionRelease')
      }).pipe(Effect.provide(TestClock.layer())),
    )
  })

  test('readProtectionRelease rejects concurrent openOrders whose IDs do not match the verified retained bracket', async () => {
    await postgres.runtime.runPromise(
      Effect.gen(function* () {
        const { basis, readMock, proof } = yield* seedProtectionReleaseReadback({
          heldStop: true,
          retainedCount: 1,
          earlyCancellation: true,
        })
        const listed = yield* readMock.orders({ status: OrderCollection.Open, limit: 500 })
        const first = listed.value[0]
        if (first === undefined) throw new Error('Expected open profit leg')
        const mismatch = yield* readProtectionRelease(
          {
            ...readMock,
            orders: () =>
              Effect.succeed({
                evidence: proof.openOrders.evidence,
                value: [{ ...first, brokerOrderId: 'wrong-order-id', clientOrderId: 'wrong-client-id' }],
              }),
          },
          basis,
          60_000,
        ).pipe(Effect.result)
        expect(Result.isFailure(mismatch)).toBe(true)
      }).pipe(Effect.provide(TestClock.layer())),
    )
  })

  const invalidCancels = [
    'cancel-event',
    'cancel-execution-id',
    'cancel-target',
    'cancel-group',
    'cancel-conflict',
  ] as const
  test.each([
    ...invalidCancels.map((reason) => ({ reason, retainedCount: 0 as const })),
    ...([1, 2, 3] as const).map((retainedCount) => ({ reason: 'cancel-conflict' as const, retainedCount })),
  ])('rejects $reason after valid cancels with $retainedCount retained groups', async ({ reason, retainedCount }) => {
    const stage = 'bayn.broker.observation.protection-probe'
    const probe = (fixtureIntents: SeededRelease['fixtureIntents'], id: string, fail = false) =>
      Effect.gen(function* () {
        const spans = captureProtectionSpans(fail, stage)
        const basis = yield* readProtectionReleaseBasis(replayAccountId, id, {
          coalescingDelayMs: 0,
          maximumReadMs: 1_800,
          maximumAgeMs: 60_000,
        }).pipe(Effect.provideService(IntentStore, fixtureIntents), Effect.withSpan(stage), Effect.provide(spans.layer))
        return { basis, attributes: spans.last() }
      })
    await postgres.runtime.runPromise(
      Effect.gen(function* () {
        const cancelProfit = reason === 'cancel-group' || reason === 'cancel-conflict'
        const {
          obsStore,
          basis,
          proof,
          claimId,
          readAt,
          revision,
          profitBrokerOrderId,
          stopBrokerOrderId,
          readMock,
          fixtureIntents,
        } = yield* seedProtectionReleaseReadback({
          heldStop: true,
          cancelProfit,
          ...(retainedCount === 0 ? {} : { retainedCount }),
          orderIds: {
            profit: '11111111-1111-4111-8111-111111111111',
            stop: '22222222-2222-4222-8222-222222222222',
          },
        })
        const makeNotification = makeBracketNotification({ basis, readAt, revision })
        const groupId = '55555555-5555-4555-8555-555555555555'
        const executionId = '66666666-6666-4666-8666-666666666666'
        const reportedProfit = (id: string, group = groupId, execution = executionId) =>
          makeNotification(
            id,
            'canceled',
            profitBrokerOrderId,
            { group_role: 'take_profit', group_id: group },
            { at: readAt, event_id: '01JEEBQG3S45A1F64HHFTYWVNG', execution_id: execution },
          )
        // Both children are still awaiting projection. A PAPER venue report may carry an ID on the requested limit.
        const events = [
          makeNotification('1'.repeat(64), 'pending_cancel', profitBrokerOrderId),
          makeNotification('2'.repeat(64), 'pending_cancel', stopBrokerOrderId),
          cancelProfit
            ? reportedProfit('3'.repeat(64))
            : makeNotification('3'.repeat(64), 'canceled', profitBrokerOrderId),
          makeNotification('4'.repeat(64), 'canceled', stopBrokerOrderId, {
            group_role: 'stop_loss',
            group_id: groupId,
          }),
        ] as const
        if (cancelProfit) {
          yield* obsStore.recordNotification(events[2])
          expect((yield* probe(fixtureIntents, nativeInput.cycleId)).basis).toBeUndefined()
          yield* obsStore.recordNotification(events[3])
          const current = (yield* probe(fixtureIntents, nativeInput.cycleId)).basis
          if (current === undefined) throw new Error('Expected a paired cancellation to permit the exact read')
          expect(yield* readProtectionRelease(readMock, current, 60_000)).toEqual(proof)
          const changed = {
            ...proof,
            root: {
              ...proof.root,
              value: {
                ...proof.root.value,
                legs: proof.root.value.legs!.map((leg) => ({ ...leg, filledAt: readAt })),
              },
            },
          }
          expect(yield* recordProtectionReleaseProof(current, changed, 60_000, claimId)).toBeUndefined()
        }
        const proofId = yield* recordProtectionReleaseProof(basis, proof, 60_000, claimId)
        if (proofId === undefined) throw new Error('Expected proof')
        const reopen = withCurrentProtectionReleaseProof(
          { proofId, accountId: replayAccountId, cycleId: nativeInput.cycleId },
          60_000,
          (stored) => Effect.succeed(stored.readback),
        )
        // Deliver all 4 notifications via obsStore.recordNotification (each bumps broker_observations.generation!).
        for (const notification of cancelProfit ? events.slice(0, 2) : events)
          yield* obsStore.recordNotification(notification)
        // Proof MUST remain valid across generation bumps and all 4 fill-free cancel notifications.
        expect(yield* reopen).toEqual(proof)
        const nextBasis = yield* readProtectionReleaseBasis(replayAccountId, nativeInput.cycleId).pipe(
          Effect.provideService(IntentStore, fixtureIntents),
        )
        expect(nextBasis).toBeDefined()

        expect(yield* probe(fixtureIntents, '0'.repeat(64))).toEqual({
          basis: undefined,
          attributes: { 'bayn.protection_release.probe.rejection': 'no-latch' },
        })
        expect(yield* probe(fixtureIntents, nativeInput.cycleId)).toEqual({ basis: nextBasis, attributes: {} })
        const conflictId = '5'.repeat(64)
        const invalid = {
          'cancel-event': makeNotification(conflictId, 'order_cancel_rejected', stopBrokerOrderId, { status: 'new' }),
          'cancel-execution-id': makeNotification(
            conflictId,
            'canceled',
            stopBrokerOrderId,
            {},
            { execution_id: executionId },
          ),
          'cancel-target': reportedProfit(conflictId),
          'cancel-group': reportedProfit(conflictId, '77777777-7777-4777-8777-777777777777'),
          'cancel-conflict': reportedProfit(conflictId, groupId, '88888888-8888-4888-8888-888888888888'),
        }
        yield* obsStore.recordNotification(invalid[reason])
        expect(yield* reopen).toBeUndefined()
        expect(
          yield* readProtectionReleaseBasis(replayAccountId, nativeInput.cycleId).pipe(
            Effect.provideService(IntentStore, fixtureIntents),
          ),
        ).toBeUndefined()
        expect(yield* probe(fixtureIntents, nativeInput.cycleId)).toEqual({
          basis: undefined,
          attributes: { 'bayn.protection_release.probe.rejection': reason },
        })
        expect((yield* probe(fixtureIntents, nativeInput.cycleId, true)).basis).toBeUndefined()
      }).pipe(Effect.provide(TestClock.layer())),
    )
  })

  test.each([true, false])(
    'coalesces an unpaired PAPER execution_id take-profit cancel (stop arrives during wait=%s)',
    async (stopArrives) => {
      await postgres.runtime.runPromise(
        Effect.gen(function* () {
          const { obsStore, basis, revision, profitBrokerOrderId, stopBrokerOrderId, fixtureIntents } =
            yield* seedProtectionReleaseReadback({
              heldStop: true,
              cancelProfit: true,
              orderIds: {
                profit: '11111111-1111-4111-8111-111111111111',
                stop: '22222222-2222-4222-8222-222222222222',
              },
            })
          const acceptedMs = Date.parse(basis.acceptedAt)
          const readAt = utcInstantFromEpochMillis(acceptedMs)
          const groupId = '55555555-5555-4555-8555-555555555555'
          const makeNotification = makeBracketNotification({ basis, readAt, revision })
          // Deliver only the take-profit cancellation with execution_id before the probe starts.
          yield* obsStore.recordNotification(
            makeNotification(
              '3'.repeat(64),
              'canceled',
              profitBrokerOrderId,
              { group_role: 'take_profit', group_id: groupId },
              {
                at: readAt,
                event_id: '01JEEBQG3S45A1F64HHFTYWVNG',
                execution_id: '66666666-6666-4666-8666-666666666666',
              },
            ),
          )
          yield* TestClock.setTime(acceptedMs)
          const clock = yield* TestClock.testClockWith(Effect.succeed)
          const stage = 'bayn.broker.observation.protection-probe'
          const spans = captureProtectionSpans(false, stage)
          let waits = 0
          const result = yield* readProtectionReleaseBasis(replayAccountId, nativeInput.cycleId, {
            coalescingDelayMs: 100,
            maximumReadMs: 1_800,
            maximumAgeMs: 60_000,
          }).pipe(
            Effect.provideService(IntentStore, fixtureIntents),
            Effect.provideService(Clock.Clock, {
              currentTimeMillis: clock.currentTimeMillis,
              currentTimeMillisUnsafe: () => clock.currentTimeMillisUnsafe(),
              currentTimeNanos: clock.currentTimeNanos,
              currentTimeNanosUnsafe: () => clock.currentTimeNanosUnsafe(),
              monotonicTimeNanos: clock.monotonicTimeNanos,
              monotonicTimeNanosUnsafe: () => clock.monotonicTimeNanosUnsafe(),
              sleep: (delay) =>
                Effect.gen(function* () {
                  waits += 1
                  yield* clock.adjust(delay)
                  if (stopArrives) {
                    yield* obsStore
                      .recordNotification(
                        makeNotification('4'.repeat(64), 'canceled', stopBrokerOrderId, {
                          group_role: 'stop_loss',
                          group_id: groupId,
                        }),
                      )
                      .pipe(Effect.orDie)
                  }
                }),
            }),
            Effect.withSpan(stage),
            Effect.provide(spans.layer),
          )
          expect(waits).toBe(1)
          if (stopArrives) {
            expect(result?.frontier.observationSourceRevision).toBe(revision)
            expect(spans.last()).toEqual({})
          } else {
            expect(result).toBeUndefined()
            expect(spans.last()).toEqual({ 'bayn.protection_release.probe.rejection': 'cancel-pair' })
          }
        }).pipe(Effect.provide(TestClock.layer())),
      )
    },
  )

  test('prefetches retained held stops concurrently with account, positions, and open orders', async () => {
    await postgres.runtime.runPromise(
      Effect.gen(function* () {
        const { basis, readMock, proof } = yield* seedProtectionReleaseReadback({
          heldStop: true,
          retainedCount: 2,
          earlyCancellation: true,
        })
        const lastRootMs = Math.max(
          Date.parse(proof.root.evidence.observedAt),
          ...(proof.retainedBrackets ?? []).map((item) => Date.parse(item.root.evidence.observedAt)),
        )
        const directAt = utcInstantFromEpochMillis(lastRootMs)
        const listAt = utcInstantFromEpochMillis(lastRootMs + 50)
        yield* TestClock.setTime(lastRootMs + 50)
        const calls: string[] = []
        const verified = yield* readProtectionRelease(
          {
            ...readMock,
            orders: (req) => {
              calls.push('orders')
              return Effect.gen(function* () {
                const res = yield* readMock.orders(req)
                return { ...res, evidence: { ...res.evidence, observedAt: listAt } }
              })
            },
            orderById: (id) => {
              calls.push(`orderById:${id}`)
              return Effect.gen(function* () {
                const res = yield* readMock.orderById(id)
                return {
                  ...res,
                  value: { ...res.value, observedAt: directAt },
                  evidence: { ...res.evidence, observedAt: directAt },
                }
              })
            },
          },
          basis,
          60_000,
        )
        expect(verified._tag).toBe('VerifiedProtectionRelease')
        expect(calls.filter((c) => c.startsWith('orderById:')).length).toBe(2)
        // A direct read predating lastRoot must still be rejected.
        const staleDirect = utcInstantFromEpochMillis(lastRootMs - 1)
        const rejected = yield* readProtectionRelease(
          {
            ...readMock,
            orderById: (id) =>
              Effect.gen(function* () {
                const res = yield* readMock.orderById(id)
                return {
                  ...res,
                  value: { ...res.value, observedAt: staleDirect },
                  evidence: { ...res.evidence, observedAt: staleDirect },
                }
              }),
          },
          basis,
          60_000,
        )
        expect(rejected).toEqual({ _tag: 'Unproven', reason: 'changed-account' })
      }).pipe(Effect.provide(TestClock.layer())),
    )
  })

  test('semantic frontier rejects an unbacked PENDING row in broker_events', async () => {
    await postgres.runtime.runPromise(
      Effect.gen(function* () {
        const { sql, basis, proof, claimId, readAt, levels, stopBrokerOrderId } = yield* seedProtectionReleaseReadback({
          heldStop: true,
          orderIds: {
            profit: '11111111-1111-4111-8111-111111111111',
            stop: '22222222-2222-4222-8222-222222222222',
          },
        })
        const proofId = yield* recordProtectionReleaseProof(basis, proof, 60_000, claimId)
        if (proofId === undefined) throw new Error('Expected proof')
        const reopen = withCurrentProtectionReleaseProof(
          { proofId, accountId: replayAccountId, cycleId: nativeInput.cycleId },
          60_000,
          (stored) => Effect.succeed(stored.readback),
        )
        expect(yield* reopen).toEqual(proof)
        yield* insertProtectionOrderEvent(
          sql,
          '9'.repeat(64),
          109,
          readAt,
          basis.command.intentId,
          stopBrokerOrderId,
          basis.protectionIntent.quantityAtoms!,
          levels,
          'PENDING',
          { parent: proof.root.value.brokerOrderId, filled: '0' },
        )
        expect(yield* reopen).toBeUndefined()
        expect(yield* readProtectionReleaseBasis(replayAccountId, nativeInput.cycleId)).toBeUndefined()
      }).pipe(Effect.provide(TestClock.layer())),
    )
  })

  test.each(['fill', 'status', 'parent', 'price', 'time in force', 'quantity', 'unrelated', 'before command'])(
    'blocks a projected stop update with a different %s before the release read',
    async (change) => {
      await postgres.runtime.runPromise(
        Effect.gen(function* () {
          const { sql, basis, readAt, levels, intentId, stopBrokerOrderId, proof } =
            yield* seedProtectionReleaseReadback()
          const parent = change === 'parent' ? 'another-parent' : proof.root.value.brokerOrderId
          yield* insertProtectionOrderEvent(
            sql,
            'b'.repeat(64),
            101,
            change === 'before command' ? utcInstantFromEpochMillis(Date.parse(basis.command.requestedAt) - 1) : readAt,
            intentId,
            change === 'unrelated' ? 'another-order' : stopBrokerOrderId,
            change === 'quantity' ? '1000000000' : basis.protectionIntent.quantityAtoms!,
            change === 'price' ? { ...levels, stopLimitPriceMicros: '1000000' } : levels,
            change === 'status' ? 'NEW' : 'CANCELED',
            {
              parent,
              filled: change === 'fill' ? '1000000000' : '0',
              tif: change === 'time in force' ? TimeInForce.ImmediateOrCancel : TimeInForce.Day,
            },
          )
          expect(yield* readProtectionReleaseBasis(replayAccountId, nativeInput.cycleId)).toBeUndefined()
        }).pipe(Effect.provide(TestClock.layer())),
      )
    },
  )

  test.each(interveningRaceCases)(
    'protection release proof locks out intervening update with explicit first mismatch: $label',
    async ({ race, expectedReason }) => {
      const spans = captureProtectionSpans()
      await postgres.runtime.runPromise(
        Effect.gen(function* () {
          const seeded = yield* seedProtectionReleaseReadback()
          yield* race(seeded)
          expect(
            yield* recordProtectionReleaseProof(seeded.basis, seeded.proof, 60_000, seeded.claimId),
          ).toBeUndefined()
          expect(spans.last()).toEqual({
            'bayn.protection_release.record.outcome': 'rejected',
            'bayn.protection_release.record.reason': expectedReason,
          })
          expect(yield* seeded.sql`SELECT count(*)::int AS count FROM protection_release_proofs`).toEqual([
            { count: 0 },
          ])
        }).pipe(Effect.provide(Layer.merge(TestClock.layer(), spans.layer))),
      )
    },
  )

  test('protection release proof rejects readback/claim guard violations with low-cardinality causes and handles conflict', async () => {
    const spans = captureProtectionSpans()
    await postgres.runtime.runPromise(
      Effect.gen(function* () {
        const { sql, basis, proof, claimId, readMs, stopBrokerOrderId } = yield* seedProtectionReleaseReadback()
        const rejections: readonly {
          readonly atMs: number
          readonly nextBasis?: typeof basis
          readonly readback: typeof proof
          readonly claim: string
          readonly reason: string
        }[] = [
          { atMs: readMs + 60_000, readback: proof, claim: claimId, reason: 'stale-readback' },
          { atMs: readMs - 1, readback: proof, claim: claimId, reason: 'clock-skew' },
          {
            atMs: readMs,
            readback: {
              ...proof,
              root: { ...proof.root, evidence: { ...proof.root.evidence, observedAt: 'not-a-date' } },
            },
            claim: claimId,
            reason: 'invalid-age',
          },
          {
            atMs: readMs,
            readback: { ...proof, command: { ...proof.command, brokerOrderId: 'other-stop' } },
            claim: claimId,
            reason: 'command-mismatch',
          },
          {
            atMs: readMs,
            readback: { ...proof, acceptedAt: new Date(Date.parse(proof.acceptedAt) + 1).toISOString() },
            claim: claimId,
            reason: 'accepted-at-mismatch',
          },
          {
            atMs: readMs,
            nextBasis: { ...basis, frontier: { ...basis.frontier, cycleVersion: '999' } },
            readback: proof,
            claim: claimId,
            reason: 'frontier-cycle-version',
          },
          {
            atMs: readMs,
            nextBasis: { ...basis, frontier: { ...basis.frontier, latestCommand: null } },
            readback: proof,
            claim: claimId,
            reason: 'frontier-latest-command',
          },
          { atMs: readMs, readback: proof, claim: 'unknown-claim', reason: 'claim-unavailable' },
        ]
        for (const { atMs, nextBasis, readback, claim, reason } of rejections) {
          yield* TestClock.setTime(atMs)
          expect(yield* recordProtectionReleaseProof(nextBasis ?? basis, readback, 60_000, claim)).toBeUndefined()
          expect(spans.last()).toEqual({
            'bayn.protection_release.record.outcome': 'rejected',
            'bayn.protection_release.record.reason': reason,
          })
        }

        const proofId = yield* recordProtectionReleaseProof(basis, proof, 60_000, claimId)
        expect(proofId).toMatch(/^[a-f0-9]{64}$/)
        expect(spans.last()).toEqual({ 'bayn.protection_release.record.outcome': 'recorded' })
        expect(yield* recordProtectionReleaseProof(basis, proof, 60_000, claimId)).toBe(proofId)
        expect(spans.last()).toEqual({ 'bayn.protection_release.record.outcome': 'replayed' })
        expect(
          yield* recordProtectionReleaseProof(
            basis,
            { ...proof, checkedAt: new Date(Date.parse(proof.checkedAt) + 1).toISOString() },
            60_000,
            claimId,
          ),
        ).toBeUndefined()
        expect(spans.last()).toEqual({
          'bayn.protection_release.record.outcome': 'rejected',
          'bayn.protection_release.record.reason': 'claim-conflict',
        })
        expect(yield* sql`SELECT count(*)::int AS count FROM protection_release_proofs`).toEqual([{ count: 1 }])

        const serialized = JSON.stringify(spans.all())
        for (const secret of [replayAccountId, nativeInput.cycleId, stopBrokerOrderId, claimId, proofId ?? ''])
          expect(serialized).not.toContain(secret)
      }).pipe(Effect.provide(Layer.merge(TestClock.layer(), spans.layer))),
    )
  })

  test('protection release proof telemetry sink failure never alters recording, replay, or rejection', async () => {
    const failingSpans = captureProtectionSpans(true)
    await postgres.runtime.runPromise(
      Effect.gen(function* () {
        const { sql, basis, proof, claimId } = yield* seedProtectionReleaseReadback()
        expect(yield* recordProtectionReleaseProof(basis, proof, 60_000, 'unknown-claim')).toBeUndefined()
        expect(yield* sql`SELECT count(*)::int AS count FROM protection_release_proofs`).toEqual([{ count: 0 }])
        const proofId = yield* recordProtectionReleaseProof(basis, proof, 60_000, claimId)
        expect(proofId).toMatch(/^[a-f0-9]{64}$/)
        expect(yield* recordProtectionReleaseProof(basis, proof, 60_000, claimId)).toBe(proofId)
        expect(yield* sql`SELECT count(*)::int AS count FROM protection_release_proofs`).toEqual([{ count: 1 }])
      }).pipe(Effect.provide(Layer.merge(TestClock.layer(), failingSpans.layer))),
    )
  })

  test('pending_protection capture hold survives recordNotification generation bumps when source_revision and quota_generation are unchanged', async () => {
    await postgres.runtime.runPromise(
      Effect.gen(function* () {
        const { sql, obsStore, basis, proof, claimId, readAt, revision } = yield* seedProtectionReleaseReadback({
          heldStop: true,
          orderIds: {
            profit: '11111111-1111-4111-8111-111111111111',
            stop: '22222222-2222-4222-8222-222222222222',
          },
        })
        const proofId = yield* recordProtectionReleaseProof(basis, proof, 60_000, claimId)
        if (proofId === undefined) throw new Error('Expected recorded protection release proof')
        const closeIntentId = '9'.repeat(64)
        const closeRiskId = '8'.repeat(64)
        const futureDeadline = new Date(Date.now() + 120_000).toISOString()
        yield* sql`UPDATE simulated_execution_clocks SET observed_at = clock_timestamp() WHERE account_id = ${replayAccountId}`
        yield* sql`INSERT INTO intents (
          intent_id, schema_version, risk_decision_id, account_id, client_order_id, symbol, side, order_type,
          time_in_force, quantity_atoms, notional_limit_micros, state, terminal_outcome, state_version,
          created_at, updated_at, strategy_name, cycle_id, decision_hash, policy_hash,
          authority_generation_hash, replan_generation_hash, limit_price_micros, protection
        )
        SELECT
          ${closeIntentId}, schema_version, NULL, account_id, 'close-hold-client', 'AAPL',
          'SELL', 'LIMIT', 'DAY', quantity_atoms, notional_limit_micros, 'PLANNED', NULL, 1,
          created_at, updated_at, strategy_name, cycle_id, ${closeIntentId}, policy_hash,
          authority_generation_hash, replan_generation_hash, limit_price_micros, NULL
        FROM intents WHERE intent_id = ${basis.command.intentId}`
        yield* sql.withTransaction(
          Effect.gen(function* () {
            yield* sql`INSERT INTO risk_decisions (
              decision_id, schema_version, input_hash, intent_id, policy_hash, outcome, reason_codes, decided_at, expires_at
            ) VALUES (
              ${closeRiskId}, 'bayn.paper-risk-decision.v1', ${'a'.repeat(64)}, ${closeIntentId},
              ${basis.protectionIntent.policyHash}, 'APPROVED', '{}', clock_timestamp() - interval '1 second', ${futureDeadline}::timestamptz
            )`
            yield* sql`UPDATE intents SET state = 'APPROVED', risk_decision_id = ${closeRiskId}, state_version = state_version + 1,
              updated_at = clock_timestamp() + interval '1 millisecond'
              WHERE intent_id = ${closeIntentId}`
            yield* sql`UPDATE intents SET state = 'IO_STARTED', state_version = state_version + 1,
              updated_at = clock_timestamp() + interval '2 milliseconds'
              WHERE intent_id = ${closeIntentId}`
          }),
        )
        const createdAt = new Date(Date.now() - 1_000).toISOString()
        yield* sql`INSERT INTO autonomous_cycle_paper_closures (cycle_id, document, created_at, expires_at)
        VALUES (
          ${nativeInput.cycleId},
          ${sql.json({
            schemaVersion: 'bayn.paper-cycle-closure.v1',
            cycleId: nativeInput.cycleId,
            contentHash: 'c'.repeat(64),
            createdAt,
            expiresAt: futureDeadline,
            document: {
              schemaVersion: 'bayn.paper-cycle-decision.v2',
              mode: 'PAPER',
              contentHash: 'd'.repeat(64),
              expiresAt: futureDeadline,
              submissionCutoffAt: futureDeadline,
              bindings: { cycleId: nativeInput.cycleId },
              orderedIntentIds: [closeIntentId],
              strategyDecision: { commitDeadlineAt: futureDeadline },
              plannerInput: { protectionClose: { proofId } },
            },
          })},
          ${createdAt}::timestamptz,
          ${futureDeadline}::timestamptz
        )`
        yield* sql`UPDATE broker_observations SET next_poll_not_before = clock_timestamp() - interval '1 second'
          WHERE account_id = ${replayAccountId}`

        const before = yield* sql<{ readonly generation: string; readonly quota_generation: string | null }>`
          SELECT generation::text AS generation, quota_generation::text AS quota_generation
          FROM broker_observations WHERE account_id = ${replayAccountId}
        `
        const holdBefore = yield* obsStore.begin('competing-capture-before-notif', 0)
        expect(holdBefore.status).toBe(BrokerObservationClaimStatus.QuotaWait)
        if (holdBefore.status === BrokerObservationClaimStatus.QuotaWait)
          expect(holdBefore.nextPollNotBeforeMs).toBeGreaterThanOrEqual(Date.parse(futureDeadline) - 1_000)

        yield* obsStore.recordNotification({
          _tag: 'TradeUpdate',
          schemaVersion: 'bayn.broker-notification.v1',
          eventId: '7'.repeat(64),
          receivedAt: readAt,
          frameJson: JSON.stringify({ stream: 'trade_updates', data: { event: 'pending_cancel' } }),
          session: {
            identityHash: '1'.repeat(64),
            accountId: replayAccountId,
            environment: BrokerEnvironment.Sandbox as BrokerEnvironment.Sandbox,
            credentialHash: '2'.repeat(64),
            sessionId: '00000000-0000-4000-8000-000000000002',
            sourceRevision: revision,
            verifiedAt: readAt,
            authenticatedAt: readAt,
            subscribedAt: readAt,
          },
        })

        const after = yield* sql<{ readonly generation: string; readonly quota_generation: string | null }>`
          SELECT generation::text AS generation, quota_generation::text AS quota_generation
          FROM broker_observations WHERE account_id = ${replayAccountId}
        `
        expect(BigInt(after[0]!.generation)).toBeGreaterThan(BigInt(before[0]!.generation))
        expect(after[0]!.quota_generation).toBe(before[0]!.quota_generation)

        const holdAfter = yield* obsStore.begin('competing-capture-after-notif', 0)
        expect(holdAfter.status).toBe(BrokerObservationClaimStatus.QuotaWait)
        if (holdAfter.status === BrokerObservationClaimStatus.QuotaWait)
          expect(holdAfter.nextPollNotBeforeMs).toBeGreaterThanOrEqual(Date.parse(futureDeadline) - 1_000)
      }).pipe(Effect.provide(TestClock.layer())),
    )
  })

  test('verifies a concurrent retained OCO protection group and rejects mismatched openOrders', async () => {
    await postgres.runtime.runPromise(
      Effect.gen(function* () {
        const { basis, readMock, proof, reconciledAt } = yield* seedProtectionReleaseReadback({
          heldStop: true,
          retainedCount: 1,
          earlyCancellation: true,
        })
        const retained = basis.retainedIntents[0]
        if (
          retained === undefined ||
          retained.protection === undefined ||
          !('profitLimitPriceMicros' in retained.protection)
        )
          throw new Error('Expected retained concurrent protection intent')
        const ocoProtection = {
          _tag: 'Oco' as const,
          profitLimitPriceMicros: retained.protection.profitLimitPriceMicros,
          stopPriceMicros: retained.protection.stopPriceMicros,
          stopLimitPriceMicros: retained.protection.stopLimitPriceMicros,
          entryDecisionHash: basis.trigger.entryDecisionHash,
        }
        const ocoRetainedIntent = {
          ...retained,
          clientOrderId: 'other-tp-client',
          protection: ocoProtection,
        }
        const state = basis.trigger.evidence.portfolio.brokerState
        const fixedOcoKnownOrders = state.orders
          .filter((order) => !(order.intentId === retained.intentId && order.parentBrokerOrderId === undefined))
          .map((order) => {
            if (order.intentId !== retained.intentId) return order
            if (order.orderType === OrderType.Limit) {
              const { parentBrokerOrderId: _dropped, ...rest } = order
              return { ...rest, status: OrderStatus.New }
            }
            return { ...order, parentBrokerOrderId: 'other-protective-tp-child', status: OrderStatus.Pending }
          })
        const ocoBasis = {
          ...basis,
          retainedIntents: [ocoRetainedIntent],
          trigger: {
            ...basis.trigger,
            evidence: {
              ...basis.trigger.evidence,
              portfolio: {
                ...basis.trigger.evidence.portfolio,
                brokerState: { ...state, orders: fixedOcoKnownOrders },
              },
            },
          },
        }
        const root = yield* readMock.orderByClientId(retained.clientOrderId)
        const [rawProfit, rawStop] = root.value.legs ?? []
        if (rawProfit === undefined || rawStop === undefined) throw new Error('Expected retained legs')
        const ocoStop = {
          ...rawStop,
          parentBrokerOrderId: rawProfit.brokerOrderId,
          orderClass: OrderClass.OneCancelsOther as const,
          status: BrokerOrderStatus.Held,
          updatedAt: reconciledAt,
        }
        const { parentBrokerOrderId: _profitParent, ...rawProfitRoot } = rawProfit
        const ocoProfit = {
          ...rawProfitRoot,
          orderClass: OrderClass.OneCancelsOther as const,
          status: BrokerOrderStatus.New,
          updatedAt: reconciledAt,
          legs: [ocoStop],
        }
        const ocoRead = {
          ...readMock,
          orderByClientId: (clientOrderId: string) =>
            clientOrderId === ocoRetainedIntent.clientOrderId
              ? Effect.succeed({ ...root, value: ocoProfit })
              : readMock.orderByClientId(clientOrderId),
          orders: () => Effect.succeed({ evidence: proof.openOrders.evidence, value: [ocoProfit] }),
          orderById: (id: string) =>
            id === ocoStop.brokerOrderId
              ? Effect.succeed({ evidence: proof.openOrders.evidence, value: ocoStop })
              : Effect.die(new Error('Unexpected direct order read')),
        }
        const verified = yield* readProtectionRelease(ocoRead, ocoBasis, 60_000)
        expect(verified._tag).toBe('VerifiedProtectionRelease')
        if (verified._tag === 'VerifiedProtectionRelease') {
          expect(verified.openOrders.value.map((o) => o.brokerOrderId).sort()).toEqual(
            [ocoProfit.brokerOrderId, ocoStop.brokerOrderId].sort(),
          )
        }
        const badOpen = yield* readProtectionRelease(
          {
            ...ocoRead,
            orders: () =>
              Effect.succeed({
                evidence: proof.openOrders.evidence,
                value: [{ ...ocoProfit, brokerOrderId: 'wrong-oco-profit', clientOrderId: 'wrong-oco-client' }],
              }),
          },
          ocoBasis,
          60_000,
        ).pipe(Effect.result)
        expect(Result.isFailure(badOpen)).toBe(true)
      }).pipe(Effect.provide(TestClock.layer())),
    )
  })

  test.each([
    { retainedCount: 1, partial: true },
    { retainedCount: 3, partial: true },
    { retainedCount: 4, partial: false },
  ] as const)(
    'keeps full capture budget for invalid or oversized retained book ($retainedCount)',
    async ({ retainedCount, partial }) => {
      await postgres.runtime.runPromise(
        Effect.gen(function* () {
          const result = yield* seedProtectionReleaseReadback({
            retainedCount,
            heldStop: true,
            ...(partial ? { partialProfitAtoms: '1000000000' } : {}),
          }).pipe(Effect.result)
          expect(Result.isFailure(result) && result.failure).toBe('NoProtectionReleaseBasis')
          const sql = yield* PgClient.PgClient
          const [row] = yield* sql`SELECT protection_read_expires_at IS NOT NULL AS unused,
          (SELECT count(*)::integer FROM protection_release_read_claims) AS claims
          FROM broker_observations WHERE account_id = ${replayAccountId}`
          expect(row).toEqual({ unused: true, claims: 0 })
        }).pipe(Effect.provide(TestClock.layer())),
      )
    },
  )

  test('verifies a bracket with a partially filled profit leg and broker-resized held stop', async () => {
    await postgres.runtime.runPromise(
      Effect.gen(function* () {
        const { basis, proof, claimId } = yield* seedProtectionReleaseReadback({
          heldStop: true,
          partialProfitAtoms: '1000000000',
        })
        const proofId = yield* recordProtectionReleaseProof(basis, proof, 60_000, claimId)
        if (proofId === undefined) throw new Error('Expected proof for partial-exit resized stop')
        const reopened = yield* withCurrentProtectionReleaseProof(
          { proofId, accountId: replayAccountId, cycleId: nativeInput.cycleId },
          60_000,
          (stored) => Effect.succeed(stored.readback),
        )
        expect(reopened).toEqual(proof)
        expect(reopened?.positions.value[0]?.quantityAtoms).toBe('4000000000')
      }).pipe(Effect.provide(TestClock.layer())),
    )
  })

  test('slow cancel past trigger commitDeadlineAt completes protection release proof, coalescing, capture hold, and enforces stale/quota/cash/duplicate guards', async () => {
    await postgres.runtime.runPromise(
      Effect.gen(function* () {
        const { entryDocument, closePolicy } = yield* buildReleaseEntry
        const { sql, obsStore, basis, readMock, claimId, readMs, reconciledAt } = yield* seedProtectionReleaseReadback({
          cancelDelayMs: 123,
          earlyCancellation: true,
          entryDocument,
          orderIds: { profit: 'protective-profit-child', stop: 'protective-stop-child' },
        })
        const acceptedMs = Date.parse(basis.acceptedAt)
        const triggerDeadlineMs = Date.parse(basis.trigger.commitDeadlineAt)
        // Advance past trigger.commitDeadlineAt (+15s from trigger.observedAt), while still within acceptedAt + 60s.
        const slowReadMs = triggerDeadlineMs + 5_000
        const slowReadAt = utcInstantFromEpochMillis(slowReadMs)
        expect(slowReadMs).toBeGreaterThan(triggerDeadlineMs)
        expect(slowReadMs - acceptedMs).toBeLessThan(60_000)

        yield* TestClock.setTime(slowReadMs)
        // Check cash drift rejection on slow cancel.
        const driftedAccount = yield* readMock.account
        const cashDrifted = yield* readProtectionRelease(
          {
            ...readMock,
            account: Effect.succeed({
              ...driftedAccount,
              value: { ...driftedAccount.value, cashMicros: String(BigInt(driftedAccount.value.cashMicros) + 1n) },
            }),
          },
          basis,
          60_000,
        )
        expect(cashDrifted._tag).toBe('Unproven')

        const makeReadAt = (observedAt: string): typeof readMock => ({
          orderByClientId: (id) =>
            Effect.gen(function* () {
              const r = yield* readMock.orderByClientId(id)
              return {
                evidence: { ...r.evidence, observedAt },
                value: {
                  ...r.value,
                  observedAt,
                  ...(r.value.legs === undefined ? {} : { legs: r.value.legs.map((l) => ({ ...l, observedAt })) }),
                },
              }
            }),
          orderById: readMock.orderById,
          orders: (q) =>
            Effect.gen(function* () {
              const r = yield* readMock.orders(q)
              return { ...r, evidence: { ...r.evidence, observedAt } }
            }),
          positions: Effect.gen(function* () {
            const r = yield* readMock.positions
            return {
              evidence: { ...r.evidence, observedAt },
              value: r.value.map((p) => ({ ...p, observedAt })),
            }
          }),
          account: Effect.gen(function* () {
            const r = yield* readMock.account
            return {
              evidence: { ...r.evidence, observedAt },
              value: { ...r.value, observedAt },
            }
          }),
        })

        // Direct readProtectionRelease accepts slow cancel when acceptedAt is still fresh (< 60s).
        const slowVerified = yield* readProtectionRelease(makeReadAt(slowReadAt), basis, 60_000)
        expect(slowVerified._tag).toBe('VerifiedProtectionRelease')
        if (slowVerified._tag !== 'VerifiedProtectionRelease') throw new Error(slowVerified.reason)

        // Direct readProtectionRelease rejects when acceptedAt is stale (>= 60s).
        const expiredAcceptMs = acceptedMs + 60_000
        const expiredAcceptAt = utcInstantFromEpochMillis(expiredAcceptMs)
        yield* TestClock.setTime(expiredAcceptMs)
        const staleAcceptRead = yield* readProtectionRelease(makeReadAt(expiredAcceptAt), basis, 60_000)
        expect(staleAcceptRead).toEqual({ _tag: 'Unproven', reason: 'stale-readback' })

        // Record proof at slowReadMs (past trigger.commitDeadlineAt).
        yield* TestClock.setTime(slowReadMs)
        const proofId = yield* recordProtectionReleaseProof(basis, slowVerified, 60_000, claimId)
        expect(proofId).toMatch(/^[a-f0-9]{64}$/)
        if (proofId === undefined) throw new Error('Expected slow cancel protection release proof to record')

        // Quota guard: no remaining protection_read_expires_at blocks additional reservations.
        expect(yield* obsStore.reserveProtectionRead(basis.command, 'no-quota-claim', 1_800, 0)).toBeUndefined()

        // readCurrentProtectionClose succeeds past trigger.commitDeadlineAt while < checkedAt + maximumQuoteAgeMs.
        const longMarketValueMicros = String(
          BigInt(driftedAccount.value.equityMicros) - BigInt(driftedAccount.value.cashMicros),
        )
        yield* sql`INSERT INTO valuations(valuation_id,schema_version,account_id,source_hash,cash_micros,
          long_market_value_micros,short_market_value_micros,equity_micros,as_of)
          VALUES (${'6'.repeat(64)},'bayn.paper-valuation.v1',${replayAccountId},${'5'.repeat(64)},
            ${driftedAccount.value.cashMicros},${longMarketValueMicros},0,${driftedAccount.value.equityMicros},${reconciledAt}::timestamptz)`
        // pending_protection capture hold extends from checkedAt + maximumQuoteAgeMs across slow cancel,
        // and releases immediately once clock reaches that deadline.
        // Build a real bayn.jev-exit-target.v5 protection-release closure so PostgreSQL constraint triggers
        // (including jev_exit_commit_deadline) are exercised end-to-end.
        const releaseDeadlineMs = slowReadMs + 10_000
        const releaseDeadlineAt = utcInstantFromEpochMillis(releaseDeadlineMs)
        const ref = { proofId, cycleId: nativeInput.cycleId, checkedAt: slowVerified.checkedAt }
        const closeEvidence = yield* readCurrentProtectionClose(ref, replayAccountId, 60_000)
        expect(closeEvidence?._tag).toBe('ProtectionRelease')
        if (closeEvidence === undefined) throw new Error('Expected ProtectionRelease close evidence')

        // At checkedAt + maximumQuoteAgeMs, readCurrentProtectionClose rejects.
        yield* TestClock.setTime(releaseDeadlineMs)
        expect(yield* readCurrentProtectionClose(ref, replayAccountId, 60_000)).toBeUndefined()

        // Expired acceptance in recordProtectionReleaseProof rejects with expired-acceptance.
        yield* TestClock.setTime(acceptedMs + 60_000)
        const freshAtExpiry = utcInstantFromEpochMillis(acceptedMs + 60_000)
        expect(
          yield* recordProtectionReleaseProof(
            basis,
            {
              ...slowVerified,
              checkedAt: freshAtExpiry,
              root: { ...slowVerified.root, evidence: { ...slowVerified.root.evidence, observedAt: freshAtExpiry } },
            },
            60_000,
            claimId,
          ),
        ).toBeUndefined()

        // Restore clock to slowReadMs (past trigger.commitDeadlineAt, within checkedAt + 10s).
        yield* TestClock.setTime(slowReadMs)
        yield* sql`UPDATE simulated_execution_clocks SET observed_at = ${slowReadAt}::timestamptz WHERE account_id = ${replayAccountId}`
        const cycleStore = yield* CycleStore
        const cycle = Option.getOrThrow(yield* cycleStore.read(nativeInput.cycleId))
        const persistedEntryDocument = Option.getOrThrow(yield* cycleStore.readDecisionDocument(nativeInput.cycleId))
        if (persistedEntryDocument.mode !== 'PAPER') throw new Error('Expected execution entry document')
        if (cycle.identity.executionPolicy.schemaVersion !== 'bayn.autonomous-cycle-execution-policy.v3')
          throw new Error('Expected v3 execution policy')
        const preparedClose = yield* prepareProtectionClosingExecutionCycleDecision(
          {
            input: {
              accountId: replayAccountId,
              authorityGenerationHash: nativeInput.authorityGenerationHash,
              reconciliationIntervalMs: 1000,
              reconciliationPassTimeoutMs: 1000,
              strategy: retainedRuntime,
              intradayMarketData: closeMarketData,
            },
            preparation: {
              executionModel: fixture.protocol.executionModel,
              executionPolicy: cycle.identity.executionPolicy,
              strategyProtocolHash: cycle.identity.strategyProtocolHash,
            },
            policy: closePolicy,
            cycle,
            entryDocument: persistedEntryDocument,
            closeExpiresAt: cycle.window.executionCloseAt,
            exitTarget: closeEvidence.trigger,
          },
          closeEvidence,
        )
        const closure = yield* Effect.fromResult(
          makeExecutionCycleClosure({
            schemaVersion: 'bayn.paper-cycle-closure.v1',
            cycleId: nativeInput.cycleId,
            entryDecisionHash: entryDocument.contentHash,
            document: preparedClose.document,
            createdAt: preparedClose.document.createdAt,
            expiresAt: preparedClose.document.expiresAt,
          }),
        )
        const closeIntentId = preparedClose.document.orderedIntentIds[0]
        const closeTarget = preparedClose.document.targetPlan.intentTargets[0]
        const closeRisk = preparedClose.document.deltaRisk[0]
        if (closeIntentId === undefined || closeTarget === undefined || closeRisk === undefined)
          throw new Error('Expected close intent target and risk decision')

        const closureStore = yield* ExecutionCycleClosureStore
        if (closureStore.stageProtectionClose === undefined) throw new Error('Expected stageProtectionClose')
        expect(yield* closureStore.stageProtectionClose(closure)).toBe(true)

        // DB-trigger fail-closed checks BEFORE the valid closure bind (PK is cycle_id).
        const assertDeferredDeadlineRejected = (doc: unknown, atIso: string) =>
          Effect.gen(function* () {
            const attempted = yield* sql
              .withTransaction(
                Effect.gen(function* () {
                  yield* sql`UPDATE simulated_execution_clocks SET observed_at = ${atIso}::timestamptz WHERE account_id = ${replayAccountId}`
                  yield* sql`INSERT INTO autonomous_cycle_paper_closures (cycle_id, document, created_at, expires_at)
                    VALUES (${nativeInput.cycleId}, ${sql.json(doc)}, ${closure.createdAt}::timestamptz, ${closure.expiresAt}::timestamptz)`
                  yield* sql`SET CONSTRAINTS jev_exit_commit_deadline IMMEDIATE`
                }),
              )
              .pipe(Effect.exit)
            expect(Exit.isFailure(attempted)).toBe(true)
            if (Exit.isFailure(attempted))
              expect(Cause.pretty(attempted.cause)).toContain(
                'initial Jev exit evidence expired before transaction commitment',
              )
          })

        // 1) Past release deadline (checkedAt + maximumQuoteAgeMs) fails with 23514.
        yield* assertDeferredDeadlineRejected(closure, releaseDeadlineAt)
        // 2) Mismatched proofId past trigger.commitDeadlineAt fails with 23514.
        yield* assertDeferredDeadlineRejected(
          {
            ...closure,
            document: {
              ...closure.document,
              plannerInput: {
                ...closure.document.plannerInput,
                protectionClose: {
                  ...closure.document.plannerInput?.protectionClose,
                  proofId: '0'.repeat(64),
                },
              },
            },
          },
          slowReadAt,
        )
        // 3) Tampered checkedAt past trigger.commitDeadlineAt fails with 23514.
        yield* assertDeferredDeadlineRejected(
          {
            ...closure,
            document: {
              ...closure.document,
              plannerInput: {
                ...closure.document.plannerInput,
                protectionClose: {
                  ...closure.document.plannerInput?.protectionClose,
                  checkedAt: utcInstantFromEpochMillis(slowReadMs + 1_000),
                },
              },
            },
          },
          slowReadAt,
        )

        // Valid slow-cancel bind commits cleanly past trigger.commitDeadlineAt while < checkedAt + maximumQuoteAgeMs.
        yield* sql`UPDATE simulated_execution_clocks SET observed_at = ${slowReadAt}::timestamptz WHERE account_id = ${replayAccountId}`
        const boundClosure = yield* closureStore.bind(closure)
        expect(boundClosure.contentHash).toBe(closure.contentHash)

        // Insert approved close intent matching the bound closure's exact hashes and risk decision.
        const decision = closeRisk.evaluation.decision
        yield* sql`INSERT INTO intents (
          intent_id, schema_version, risk_decision_id, account_id, client_order_id, symbol, side, order_type,
          time_in_force, quantity_atoms, notional_limit_micros, state, terminal_outcome, state_version,
          created_at, updated_at, strategy_name, cycle_id, decision_hash, policy_hash,
          authority_generation_hash, replan_generation_hash, limit_price_micros, protection
        ) VALUES (
          ${closeIntentId}, 'bayn.execution-intent.v5', NULL, ${replayAccountId},
          ${clientOrderIdForIntentId(closeIntentId)}, ${closeTarget.symbol}, ${closeTarget.side},
          ${closeTarget.orderType}, ${closeTarget.timeInForce}, ${closeTarget.quantityAtoms},
          ${closeRisk.notionalLimitMicros}, 'PLANNED', NULL, 1,
          ${closure.createdAt}::timestamptz, ${closure.createdAt}::timestamptz, 'jev',
          ${nativeInput.cycleId}, ${boundClosure.document.bindings.strategyDecisionHash},
          ${boundClosure.document.bindings.policyHash}, ${nativeInput.authorityGenerationHash},
          NULL, ${closeRisk.limitPriceMicros}, NULL
        )`
        yield* sql.withTransaction(
          Effect.gen(function* () {
            yield* sql`INSERT INTO risk_decisions (
              decision_id, schema_version, input_hash, intent_id, policy_hash, outcome, reason_codes, decided_at, expires_at
            ) VALUES (
              ${decision.decisionId}, 'bayn.paper-risk-decision.v1', ${decision.inputHash}, ${closeIntentId},
              ${boundClosure.document.bindings.policyHash}, 'APPROVED', '{}',
              ${decision.decidedAt}::timestamptz, ${decision.expiresAt}::timestamptz
            )`
            yield* sql`UPDATE intents SET state = 'APPROVED', risk_decision_id = ${decision.decisionId}, state_version = state_version + 1,
              updated_at = ${slowReadAt}::timestamptz + interval '1 millisecond'
              WHERE intent_id = ${closeIntentId}`
          }),
        )

        // readProtectionSubmit('admission') succeeds past trigger.commitDeadlineAt, rejects at releaseDeadlineAt.
        expect(yield* readProtectionSubmit(closeIntentId, proofId, 'admission', releaseDeadlineAt)).toBeDefined()
        let expiredAdmission: unknown = 'not-checked'
        const rolledBack = yield* sql
          .withTransaction(
            Effect.gen(function* () {
              yield* TestClock.setTime(releaseDeadlineMs)
              yield* sql`UPDATE simulated_execution_clocks SET observed_at = ${releaseDeadlineAt}::timestamptz WHERE account_id = ${replayAccountId}`
              expiredAdmission = yield* readProtectionSubmit(closeIntentId, proofId, 'admission', releaseDeadlineAt)
              return yield* Effect.fail('rollback clock advance' as const)
            }),
          )
          .pipe(Effect.exit)
        expect(Exit.isFailure(rolledBack)).toBe(true)
        expect(expiredAdmission).toBeUndefined()

        // Transition close intent to IO_STARTED + SUBMIT_STARTED (triggers retain_protection_close_decision_admission).
        yield* TestClock.setTime(slowReadMs)
        yield* sql.withTransaction(
          Effect.gen(function* () {
            yield* sql`UPDATE intents SET state = 'IO_STARTED', state_version = state_version + 1,
              updated_at = ${slowReadAt}::timestamptz + interval '2 milliseconds'
              WHERE intent_id = ${closeIntentId}`
            yield* sql`INSERT INTO mutation_events (
              event_id, schema_version, mutation_id, intent_id, operation, sequence, event_type, request_hash,
              consistency_delay_ms, occurred_at
            ) VALUES (
              ${'b'.repeat(64)}, 'bayn.paper-mutation-event.v1', ${'b'.repeat(64)}, ${closeIntentId}, 'SUBMIT', 1, 'SUBMIT_STARTED',
              ${'c'.repeat(64)}, 1000, ${slowReadAt}::timestamptz
            )`
          }),
        )
        expect(yield* readProtectionSubmit(closeIntentId, proofId, 'transmission')).toBeDefined()

        yield* sql`UPDATE broker_observations SET next_poll_not_before = date_trunc('milliseconds', clock_timestamp()) - interval '1 second'
          WHERE account_id = ${replayAccountId}`
        const heldDuringSlowWindow = yield* obsStore.begin('hold-slow-cancel', 0)
        expect(heldDuringSlowWindow.status).toBe(BrokerObservationClaimStatus.QuotaWait)
        if (heldDuringSlowWindow.status === BrokerObservationClaimStatus.QuotaWait) {
          expect(heldDuringSlowWindow.nextPollNotBeforeMs).toBeGreaterThanOrEqual(releaseDeadlineMs)
        }
        yield* sql`UPDATE simulated_execution_clocks SET observed_at = ${releaseDeadlineAt}::timestamptz WHERE account_id = ${replayAccountId}`
        const releasedAfterSlowWindow = yield* obsStore.begin('release-slow-cancel', 0)
        expect(releasedAfterSlowWindow.status).toBe(BrokerObservationClaimStatus.Reserved)

        // Duplicate sale guard: once a close intent enters IO_STARTED with SUBMIT_STARTED, basis is no longer returned.
        yield* TestClock.setTime(readMs)
        expect(yield* readProtectionReleaseBasis(replayAccountId, nativeInput.cycleId)).toBeUndefined()
      }).pipe(withReleaseProviders),
    )
  })

  test.each([
    { label: 'single-symbol', partialProfitAtoms: undefined },
    { label: 'partial-profit resized stop', partialProfitAtoms: '1000000000' },
  ])(
    'pending_protection holds capture through unstaged Phase 1 grace and staged Phase 2, staged reads work, and proof cache stays fail-closed ($label)',
    async ({ partialProfitAtoms }) => {
      await postgres.runtime.runPromise(
        Effect.gen(function* () {
          const { entryDocument, closePolicy } = yield* buildReleaseEntry
          const { sql, obsStore, basis, proof, claimId, readAt, readMs, reconciledAt } =
            yield* seedProtectionReleaseReadback({
              heldStop: true,
              ...(partialProfitAtoms === undefined ? { earlyCancellation: true } : { partialProfitAtoms }),
              entryDocument,
              orderIds: { profit: 'protective-profit-child', stop: 'protective-stop-child' },
            })
          const proofId = yield* recordProtectionReleaseProof(basis, proof, 60_000, claimId)
          expect(proofId).toMatch(/^[a-f0-9]{64}$/)
          if (proofId === undefined) throw new Error('Expected recorded proof')

          const beforeQuota = yield* sql<{ readonly quota_generation: string | null }>`
            SELECT quota_generation::text AS quota_generation FROM broker_observations WHERE account_id = ${replayAccountId}
          `
          yield* sql`UPDATE broker_observations SET next_poll_not_before = date_trunc('milliseconds', clock_timestamp()) - interval '1 second'
            WHERE account_id = ${replayAccountId}`
          yield* sql`UPDATE simulated_execution_clocks SET observed_at = ${readAt}::timestamptz WHERE account_id = ${replayAccountId}`

          // Phase 1 hold: unstaged proof holds off capture during the 2,000ms dispatch grace without bumping quota_generation.
          const phase1Hold = yield* obsStore.begin('competing-phase1', 0)
          expect(phase1Hold.status).toBe(BrokerObservationClaimStatus.QuotaWait)
          if (phase1Hold.status === BrokerObservationClaimStatus.QuotaWait) {
            expect(phase1Hold.nextPollNotBeforeMs).toBeGreaterThanOrEqual(readMs + 2_000)
          }
          const afterPhase1Quota = yield* sql<{ readonly quota_generation: string | null }>`
            SELECT quota_generation::text AS quota_generation FROM broker_observations WHERE account_id = ${replayAccountId}
          `
          expect(afterPhase1Quota[0]?.quota_generation).toBe(beforeQuota[0]?.quota_generation)

          // Verify proof cache returns identical verified evidence on repeated calls.
          const readProofOnce = () =>
            withCurrentProtectionReleaseProof(
              { proofId, cycleId: nativeInput.cycleId, accountId: replayAccountId },
              60_000,
              (evidence, trigger) => Effect.succeed({ evidence, trigger }),
            )
          const firstProof = yield* readProofOnce()
          const secondProof = yield* readProofOnce()
          expect(firstProof).toBeDefined()
          expect(secondProof).toEqual(firstProof)

          // Stage a valid protection close plan (Phase 2).
          const cycleStore = yield* CycleStore
          const cycle = Option.getOrThrow(yield* cycleStore.read(nativeInput.cycleId))
          const persistedEntryDocument = Option.getOrThrow(yield* cycleStore.readDecisionDocument(nativeInput.cycleId))
          if (persistedEntryDocument.mode !== 'PAPER') throw new Error('Expected execution entry document')
          if (cycle.identity.executionPolicy.schemaVersion !== 'bayn.autonomous-cycle-execution-policy.v3')
            throw new Error('Expected v3 execution policy')
          const ref = { proofId, cycleId: nativeInput.cycleId, checkedAt: proof.checkedAt }
          yield* seedReleaseValuation(sql, reconciledAt)
          const closeEvidence = yield* readCurrentProtectionClose(ref, replayAccountId, 60_000)
          expect(closeEvidence?._tag).toBe('ProtectionRelease')
          if (closeEvidence === undefined) throw new Error('Expected ProtectionRelease close evidence')
          const preparedClose = yield* prepareProtectionClosingExecutionCycleDecision(
            {
              input: {
                accountId: replayAccountId,
                authorityGenerationHash: nativeInput.authorityGenerationHash,
                reconciliationIntervalMs: 1000,
                reconciliationPassTimeoutMs: 1000,
                strategy: retainedRuntime,
                intradayMarketData: closeMarketData,
              },
              preparation: {
                executionModel: fixture.protocol.executionModel,
                executionPolicy: cycle.identity.executionPolicy,
                strategyProtocolHash: cycle.identity.strategyProtocolHash,
              },
              policy: closePolicy,
              cycle,
              entryDocument: persistedEntryDocument,
              closeExpiresAt: cycle.window.executionCloseAt,
              exitTarget: closeEvidence.trigger,
            },
            closeEvidence,
          )
          const closure = yield* Effect.fromResult(
            makeExecutionCycleClosure({
              schemaVersion: 'bayn.paper-cycle-closure.v1',
              cycleId: nativeInput.cycleId,
              entryDecisionHash: persistedEntryDocument.contentHash,
              document: preparedClose.document,
              createdAt: preparedClose.document.createdAt,
              expiresAt: preparedClose.document.expiresAt,
            }),
          )
          const closureStore = yield* ExecutionCycleClosureStore
          if (closureStore.stageProtectionClose === undefined) throw new Error('Expected stageProtectionClose')
          expect(yield* closureStore.stageProtectionClose(closure)).toBe(true)

          // readStagedProtectionClose returns Some(closure) for matching proofId+cycleId and None otherwise.
          if (closureStore.readStagedProtectionClose === undefined)
            throw new Error('Expected readStagedProtectionClose')
          const stagedRead = yield* closureStore.readStagedProtectionClose(proofId, nativeInput.cycleId)
          expect(Option.isSome(stagedRead)).toBe(true)
          if (Option.isSome(stagedRead)) expect(stagedRead.value.contentHash).toBe(closure.contentHash)
          expect(
            Option.isNone(yield* closureStore.readStagedProtectionClose('0'.repeat(64), nativeInput.cycleId)),
          ).toBe(true)
          expect(Option.isNone(yield* closureStore.readStagedProtectionClose(proofId, '0'.repeat(64)))).toBe(true)

          // Phase 2: staged close plan holds off capture beyond Phase 1 grace through the close deadline.
          const graceExpiredAt = utcInstantFromEpochMillis(readMs + 2_000)
          yield* sql`UPDATE simulated_execution_clocks SET observed_at = ${graceExpiredAt}::timestamptz WHERE account_id = ${replayAccountId}`
          yield* sql`UPDATE broker_observations SET next_poll_not_before = date_trunc('milliseconds', clock_timestamp()) - interval '1 second'
            WHERE account_id = ${replayAccountId}`
          const phase2Hold = yield* obsStore.begin('competing-phase2', 0)
          expect(phase2Hold.status).toBe(BrokerObservationClaimStatus.QuotaWait)
          const afterPhase2Quota = yield* sql<{ readonly quota_generation: string | null }>`
            SELECT quota_generation::text AS quota_generation FROM broker_observations WHERE account_id = ${replayAccountId}
          `
          expect(afterPhase2Quota[0]?.quota_generation).toBe(beforeQuota[0]?.quota_generation)

          // Bind succeeds via RETURNING fast path and returns exact closure.
          const bound = yield* closureStore.bind(closure)
          expect(bound.contentHash).toBe(closure.contentHash)

          // Cached proof still rejects immediately when TestClock crosses maxAgeMs.
          yield* TestClock.setTime(readMs + 60_000)
          expect(yield* readProofOnce()).toBeUndefined()

          // Cached proof also rejects immediately on a post-reconciliation broker event even while fresh.
          yield* TestClock.setTime(readMs)
          expect(yield* readProofOnce()).toBeDefined()
          const postProofEventId = partialProfitAtoms === undefined ? '9'.repeat(64) : '8'.repeat(64)
          yield* insertProtectionOrderEvent(
            sql,
            postProofEventId,
            999,
            readAt,
            basis.command.intentId,
            'protective-stop-child',
            '1000000000',
            {
              stopPriceMicros: '100000000',
              stopLimitPriceMicros: '99000000',
            },
            OrderStatus.Canceled,
          )
          expect(yield* readProofOnce()).toBeUndefined()
        }).pipe(withReleaseProviders),
      )
    },
  )

  test.each([
    { label: 'single-symbol', retainedCount: undefined },
    { label: 'multi-symbol retained protection', retainedCount: 1 as const },
  ])(
    'Phase 1 capture hold releases after grace window and cached proof rejects immediately on quota_generation bump ($label)',
    async ({ retainedCount }) => {
      await postgres.runtime.runPromise(
        Effect.gen(function* () {
          const { sql, obsStore, basis, proof, claimId, readAt, readMs } = yield* seedProtectionReleaseReadback({
            heldStop: true,
            earlyCancellation: true,
            ...(retainedCount === undefined ? {} : { retainedCount }),
          })
          const proofId = yield* recordProtectionReleaseProof(basis, proof, 60_000, claimId)
          if (proofId === undefined) throw new Error('Expected recorded proof')
          const readProofOnce = () =>
            withCurrentProtectionReleaseProof(
              { proofId, cycleId: nativeInput.cycleId, accountId: replayAccountId },
              60_000,
              (evidence, trigger) => Effect.succeed({ evidence, trigger }),
            )
          expect(yield* readProofOnce()).toBeDefined()

          yield* sql`UPDATE broker_observations SET next_poll_not_before = date_trunc('milliseconds', clock_timestamp()) - interval '1 second'
            WHERE account_id = ${replayAccountId}`
          yield* sql`UPDATE simulated_execution_clocks SET observed_at = ${readAt}::timestamptz WHERE account_id = ${replayAccountId}`
          const held = yield* obsStore.begin('phase1-held', 0)
          expect(held.status).toBe(BrokerObservationClaimStatus.QuotaWait)

          const graceExpiredAt = utcInstantFromEpochMillis(readMs + 2_000)
          yield* sql`UPDATE simulated_execution_clocks SET observed_at = ${graceExpiredAt}::timestamptz WHERE account_id = ${replayAccountId}`
          const released = yield* obsStore.begin('phase1-released', 0)
          expect(released.status).toBe(BrokerObservationClaimStatus.Reserved)

          // Cached proof MUST immediately reject after capture bumped quota_generation.
          expect(yield* readProofOnce()).toBeUndefined()
        }).pipe(Effect.provide(TestClock.layer())),
      )
    },
  )

  test('Dec 29 slow cancel recovers pending release cycle after invalidated capture while rejecting working 204 readback and proved cycle', async () => {
    await postgres.runtime.runPromise(
      Effect.gen(function* () {
        const { sql, obsStore, basis, readMock, proof, claimId } = yield* seedProtectionReleaseReadback({
          cancelDelayMs: 5_022,
          earlyCancellation: true,
        })
        // Simulate concurrent capture that observed healthy rate-limit headroom, then got invalidated mid-capture.
        yield* sql`UPDATE broker_observations SET next_poll_not_before = date_trunc('milliseconds', clock_timestamp()) - interval '1 second'
          WHERE account_id = ${replayAccountId}`
        const inFlight = yield* obsStore.begin('dec29-concurrent-freshness', 0)
        expect(inFlight.status).toBe(BrokerObservationClaimStatus.Reserved)
        if (inFlight.status !== BrokerObservationClaimStatus.Reserved) throw new Error('Expected reserved ticket')
        yield* obsStore.invalidate
        const expiresAtMs = Date.now() + 60_000
        yield* obsStore.failed(inFlight.ticket, Date.now() + 17_000, { expiresAtMs, requestCostMs: 600 })

        // Restored allowance survives invalidation; pending discovery finds the exact active unproved cycle.
        const [restored] = yield* sql<{ readonly has_allowance: boolean }>`
          SELECT protection_read_expires_at IS NOT NULL AS has_allowance
          FROM broker_observations WHERE account_id = ${replayAccountId}
        `
        expect(restored?.has_allowance).toBe(true)
        expect(yield* readPendingProtectionReleaseCycleId(replayAccountId)).toBe(nativeInput.cycleId)

        // Single-use claim guard rejects a duplicate claim for the same cancel command.
        expect(
          yield* obsStore.reserveProtectionRead(
            basis.command,
            'dec29-release-recovery-dup',
            1_800,
            basis.retainedIntents.length,
          ),
        ).toBeUndefined()

        // Working broker order (204 alone without canceled readback) fails closed.
        const workingRead: typeof readMock = {
          ...readMock,
          orderByClientId: (id) =>
            Effect.map(readMock.orderByClientId(id), (result) => ({
              ...result,
              value: {
                ...result.value,
                ...(result.value.legs === undefined
                  ? {}
                  : {
                      legs: result.value.legs.map((leg) => {
                        if (leg.brokerOrderId !== basis.command.brokerOrderId) return leg
                        const { canceledAt: _canceledAt, ...workingLeg } = leg
                        return { ...workingLeg, status: BrokerOrderStatus.New }
                      }),
                    }),
              },
            })),
        }
        const unproven = yield* readProtectionRelease(workingRead, basis, 60_000)
        expect(unproven._tag).toBe('Unproven')

        // Stale basis captured before the invalidated capture bumped quota_generation must reject.
        expect(yield* recordProtectionReleaseProof(basis, proof, 60_000, claimId)).toBeUndefined()

        // Fresh basis after the invalidated capture restores allowance, proves release, and clears pending discovery.
        const freshBasis = yield* readProtectionReleaseBasis(replayAccountId, nativeInput.cycleId)
        if (freshBasis === undefined) throw new Error('Expected fresh protection release basis')
        const proofId = yield* recordProtectionReleaseProof(freshBasis, proof, 60_000, claimId)
        expect(proofId).toMatch(/^[a-f0-9]{64}$/)
        expect(yield* readPendingProtectionReleaseCycleId(replayAccountId)).toBeUndefined()

        // A newer reanchor cancel command with a receipt never reopens pending release discovery.
        const reanchorAt = utcInstantFromEpochMillis(Date.parse(basis.command.requestedAt) + 10_000)
        yield* sql`INSERT INTO native_protection_cancel_commands (intent_id, account_id, broker_order_id, requested_at, exit_target, reanchor)
          VALUES (${basis.command.intentId}, ${replayAccountId}, ${basis.command.brokerOrderId}, ${reanchorAt}::timestamptz, NULL, true)`
        yield* sql`INSERT INTO native_protection_cancel_receipts (
          intent_id, account_id, broker_order_id, requested_at,
          request_hash, request_id, response_status, response_content_hash, observed_at
        ) VALUES (
          ${basis.command.intentId}, ${replayAccountId}, ${basis.command.brokerOrderId}, ${reanchorAt}::timestamptz,
          ${'f'.repeat(64)}, 'reanchor-req', 204, ${'e'.repeat(64)}, ${reanchorAt}::timestamptz
        )`
        expect(yield* readPendingProtectionReleaseCycleId(replayAccountId)).toBeUndefined()
      }).pipe(Effect.provide(TestClock.layer())),
    )
  })

  test.each(['timeout-unknown', 'newer-reconciliation', 'closed'] as const)(
    'readPendingProtectionReleaseCycleId returns undefined for adverse case: %s',
    async (scenario) => {
      await postgres.runtime.runPromise(
        Effect.gen(function* () {
          const { sql, basis, reconciledAt, readAt } = yield* seedProtectionReleaseReadback({
            cancelDelayMs: 5_022,
            earlyCancellation: true,
          })
          expect(yield* readPendingProtectionReleaseCycleId(replayAccountId)).toBe(nativeInput.cycleId)
          if (scenario === 'timeout-unknown') {
            yield* sql`INSERT INTO native_protection_cancel_commands (intent_id, account_id, broker_order_id, requested_at, exit_target, reanchor)
              VALUES (${basis.command.intentId}, ${replayAccountId}, ${basis.command.brokerOrderId},
                ${utcInstantFromEpochMillis(Date.parse(basis.command.requestedAt) + 10_000)}::timestamptz,
                ${sql.json(basis.trigger)}, false)`
          } else if (scenario === 'newer-reconciliation') {
            const newerReconciledAt = utcInstantFromEpochMillis(Date.parse(reconciledAt) + 5_000)
            const schemaVersion = basis.trigger.evidence.portfolio.brokerState.reconciliation.schemaVersion
            yield* sql`INSERT INTO reconciliations (reconciliation_id, schema_version, account_id, expected_hash, observed_hash,
              content_hash, status, discrepancies, reconciled_at)
              VALUES (${'d'.repeat(64)}, ${schemaVersion}, ${replayAccountId},
                ${'c'.repeat(64)}, ${'c'.repeat(64)}, ${'b'.repeat(64)}, 'EXACT', '[]'::jsonb, ${newerReconciledAt}::timestamptz)`
          } else {
            const expiresAt = utcInstantFromEpochMillis(Date.parse(readAt) + 60_000)
            const closureDoc = {
              schemaVersion: 'bayn.paper-cycle-closure.v1',
              cycleId: nativeInput.cycleId,
              createdAt: readAt,
              expiresAt,
              contentHash: 'e'.repeat(64),
              document: { schemaVersion: 'bayn.paper-cycle-decision.v2', mode: 'PAPER', contentHash: 'f'.repeat(64) },
            }
            yield* sql`INSERT INTO autonomous_cycle_paper_closures (cycle_id, document, created_at, expires_at)
              VALUES (${nativeInput.cycleId}, ${sql.json(closureDoc)}, ${readAt}::timestamptz, ${expiresAt}::timestamptz)`
          }
          expect(yield* readPendingProtectionReleaseCycleId(replayAccountId)).toBeUndefined()
        }).pipe(Effect.provide(TestClock.layer())),
      )
    },
  )

  test.each(['unprojected-partial-fill', 'same-ms-unposted-fill', 'post-proof-fill', 'activity-fill'] as const)(
    'partial protective fill releases pending capture lease and rejects stale proof: %s',
    async (channel) => {
      await postgres.runtime.runPromise(
        Effect.gen(function* () {
          const {
            sql,
            obsStore,
            basis,
            proof,
            claimId,
            intentId,
            readAt,
            readMs,
            reconciledAt,
            levels,
            revision,
            stopBrokerOrderId,
          } = yield* seedProtectionReleaseReadback({
            cancelDelayMs: 5_022,
            earlyCancellation: true,
          })
          const proofId = yield* recordProtectionReleaseProof(basis, proof, 60_000, claimId)
          if (proofId === undefined) throw new Error('Expected recorded protection release proof')
          const equity = basis.trigger.evidence.portfolio.brokerState.account.equityMicros
          yield* sql`INSERT INTO valuations(valuation_id,schema_version,account_id,source_hash,cash_micros,
            long_market_value_micros,short_market_value_micros,equity_micros,as_of)
            VALUES (${'6'.repeat(64)},'bayn.paper-valuation.v1',${replayAccountId},${'5'.repeat(64)},${equity},0,0,${equity},${reconciledAt})`

          const futureAt = utcInstantFromEpochMillis(readMs + 60_000)
          const stagedDoc = {
            cycleId: nativeInput.cycleId,
            expiresAt: futureAt,
            document: {
              submissionCutoffAt: futureAt,
              strategyDecision: {
                commitDeadlineAt: basis.trigger.commitDeadlineAt,
                evidence: { protocol: { maximumQuoteAgeMs: 10_000 } },
              },
              deltaRisk: [{ evaluation: { decision: { expiresAt: futureAt } } }],
              plannerInput: { protectionClose: { proofId, checkedAt: proof.checkedAt } },
            },
          }
          yield* sql`INSERT INTO protection_release_close_plans (proof_id, cycle_id, document)
            VALUES (${proofId}, ${nativeInput.cycleId}, ${sql.json(stagedDoc)})`

          // Clean state: staged close plan holds the pending_protection capture lease.
          yield* sql`UPDATE broker_observations SET next_poll_not_before = date_trunc('milliseconds', clock_timestamp()) - interval '1 second'
            WHERE account_id = ${replayAccountId}`
          yield* sql`UPDATE simulated_execution_clocks SET observed_at = ${readAt}::timestamptz WHERE account_id = ${replayAccountId}`
          const heldBeforeFill = yield* obsStore.begin('releaseintegrity-held-before-fill', 0)
          expect(heldBeforeFill.status).toBe(BrokerObservationClaimStatus.QuotaWait)

          const reopen = withCurrentProtectionReleaseProof(
            { proofId, accountId: replayAccountId, cycleId: nativeInput.cycleId },
            60_000,
            (evidence) => Effect.succeed(evidence.readback),
          )
          const readClose = readCurrentProtectionClose(
            { proofId, cycleId: nativeInput.cycleId, checkedAt: proof.checkedAt },
            replayAccountId,
            60_000,
          )
          expect(yield* reopen).toEqual(proof)
          expect((yield* readClose)?.protectionClose.proofId).toBe(proofId)

          // Inject partial protective fill via the selected channel.
          const fillTime = channel === 'same-ms-unposted-fill' ? reconciledAt : utcInstantFromEpochMillis(readMs + 100)
          const partialEventId = '9'.repeat(64)
          if (channel === 'unprojected-partial-fill') {
            const notification = makeBracketNotification({ basis, readAt: fillTime, revision })(
              partialEventId,
              'partial_fill',
              stopBrokerOrderId,
              { status: 'partially_filled', filled_qty: '1', updated_at: fillTime },
              { qty: '1', price: String(Number(levels.stopLimitPriceMicros) / 1_000_000) },
            )
            yield* sql`INSERT INTO broker_source_events (account_id, event_id, source_revision, received_at, recorded_at, event_kind, session_id, notification)
              VALUES (${replayAccountId}, ${partialEventId}, ${revision}, ${fillTime}::timestamptz, ${fillTime}::timestamptz,
                'TradeUpdate', 'session-releaseintegrity', ${JSON.stringify(notification)}::jsonb)`
          } else if (channel === 'same-ms-unposted-fill' || channel === 'post-proof-fill') {
            const fillQty = '1000000000'
            const priceAtoms = `${levels.stopLimitPriceMicros}000`
            yield* sql.withTransaction(
              Effect.gen(function* () {
                yield* sql`INSERT INTO broker_events (event_id, schema_version, content_hash, event_kind, broker, account_id,
                  source_event_id, source_sequence, occurred_at, observed_at)
                  VALUES (${partialEventId}, 'bayn.paper-broker-event.v1', ${partialEventId}, 'FILL', 'ALPACA',
                    ${replayAccountId}, 'releaseintegrity-partial-fill-1', 201, ${fillTime}::timestamptz, ${fillTime}::timestamptz)`
                yield* sql`INSERT INTO fills (event_id, account_id, schema_version, fill_id, broker_order_id, client_order_id,
                  intent_id, symbol, side, quantity_atoms, price_atoms, fee_micros, source_timestamp)
                  VALUES (${partialEventId}, ${replayAccountId}, 'bayn.fill.v2', 'releaseintegrity-partial-fill-1',
                    ${stopBrokerOrderId}, 'stop-client', ${intentId}, 'AAPL', 'SELL', ${fillQty}, ${priceAtoms}, '0',
                    ${fillTime.replace('Z', '000000Z')})`
              }),
            )
          } else {
            yield* sql`INSERT INTO broker_activity_events (
              account_id, source_event_id, transport_event_id, source_event_hash, source_revision, ref_id,
              activity_type, session_id, request_id, received_at, recorded_at, activity_json
            ) VALUES (
              ${replayAccountId}, '00000000000000000000000099', ${'9'.repeat(64)}, ${'8'.repeat(64)}, ${revision},
              '00000000-0000-4000-8000-000000000099', 'FILL', 'session-releaseintegrity', 'req-fill',
              ${fillTime}::timestamptz, ${fillTime}::timestamptz, '{}'
            )`
          }

          // 1. Stale proof is rejected (prevents double-close).
          expect(yield* reopen).toBeUndefined()
          expect(yield* readClose).toBeUndefined()
          expect(yield* readProtectionSubmit(intentId, proofId, 'admission')).toBeUndefined()

          // 2. Capture lease MUST be released immediately so fresh reconciliation absorbs the partial fill.
          const afterFill = yield* obsStore.begin('releaseintegrity-after-fill', 0)
          expect(afterFill.status).toBe(BrokerObservationClaimStatus.Reserved)
        }).pipe(Effect.provide(TestClock.layer())),
      )
    },
  )

  test('Restate freshness retry after proof commit before ctx.run returns recovers original proof and wakes controller', async () => {
    await postgres.runtime.runPromise(
      Effect.gen(function* () {
        const { sql, obsStore, readMock, fixtureIntents, revision, readMs, reconciledAt } =
          yield* seedProtectionReleaseReadback({
            cancelDelayMs: 5_022,
            earlyCancellation: true,
            reserveClaim: false,
          })
        yield* seedReleaseValuation(sql, reconciledAt)
        const rejectedSnapshotHash = 'c'.repeat(64)
        const controllerKey = '1'.repeat(64)
        const runResults = new Map<string, unknown>()
        const deliveries: { service: string; method: string; parameter: unknown; idempotencyKey: string }[] = []
        const durable = new Map<string, unknown>([
          [
            'observation',
            {
              sourceRevision: revision,
              epoch: 1,
              sequence: 1,
              captureScheduled: false,
              nextCaptureNotBeforeMs: 0,
              lastSnapshotHash: rejectedSnapshotHash,
              lastObservedAt: utcInstantFromEpochMillis(readMs),
            },
          ],
          ['pending-protection-release', { cycleId: nativeInput.cycleId, remainingReconcileAttempts: 2 }],
        ])
        let brokerReads = 0
        const countingRead: typeof readMock = {
          ...readMock,
          orderByClientId: (clientOrderId) =>
            Effect.sync(() => {
              brokerReads += 1
            }).pipe(Effect.andThen(readMock.orderByClientId(clientOrderId))),
        }
        const runEffect = Effect.runPromiseWith(yield* Effect.context<PgClient.PgClient | WriterFence>())
        const probeCycle = (accountId: string, cycleId: string, claimId: string) =>
          Effect.gen(function* () {
            const retained = yield* readProtectionReleaseReference(accountId, cycleId, claimId)
            if (retained !== undefined) return { proof: retained }
            const basis = yield* readProtectionReleaseBasis(accountId, cycleId)
            if (basis === undefined) return undefined
            const paidAtMs = yield* obsStore.reserveProtectionRead(
              basis.command,
              claimId,
              1_800,
              basis.retainedIntents.length,
            )
            if (paidAtMs === undefined) return undefined
            const observed = yield* readProtectionRelease(countingRead, basis, 60_000)
            const nextPollNotBeforeMs = Math.ceil(paidAtMs)
            yield* obsStore.settleProtectionRead(claimId, nextPollNotBeforeMs)
            if (observed._tag !== 'VerifiedProtectionRelease') return { nextPollNotBeforeMs }
            const proofId = yield* recordProtectionReleaseProof(basis, observed, 60_000, claimId)
            return proofId === undefined
              ? { nextPollNotBeforeMs }
              : {
                  proof: { proofId, cycleId: basis.trigger.cycleId, checkedAt: observed.checkedAt },
                  nextPollNotBeforeMs,
                }
          }).pipe(Effect.provideService(IntentStore, fixtureIntents))

        let pendingAttempts = 0
        const obs = (
          makeBaynBrokerObservations(
            {
              controllerKey,
              sourceRevision: revision,
              maxAgeMs: 60_000,
              freshnessLeadMs: 30_000,
              operationTimeoutMs: 30_000,
            },
            {
              verifyNotification: () => {
                throw new Error('unexpected verifyNotification')
              },
              activate: async () => undefined,
              recordNotification: async () => ({ covered: false }),
              isNotificationCovered: async () => false,
              isSourceNotificationCovered: async () => false,
              isActivityHeartbeatCovered: async () => false,
              project: async () => {
                throw new Error('unexpected project')
              },
              invalidate: async () => undefined,
              poll: async () => {
                throw new Error('unexpected poll')
              },
              probeProtection: async () => undefined,
              probePendingProtection: async (_signal, claimId) =>
                runEffect(
                  probePendingProtectionRelease(replayAccountId, claimId, (cycleId, id) =>
                    probeCycle(replayAccountId, cycleId, id),
                  ),
                ),
            },
          ) as unknown as {
            object: {
              freshness: (ctx: ObjectContext, candidate: unknown) => Promise<void>
            }
          }
        ).object

        let requestId = 'req-claim-retry'
        const context = {
          key: controllerKey,
          date: { now: async () => readMs },
          console: { warn: () => undefined },
          request: () => ({ id: requestId, attemptCompletedSignal: new AbortController().signal }),
          get: async (k: string) => durable.get(k) ?? null,
          set: (k: string, v: unknown) => durable.set(k, v),
          clear: (k: string) => durable.delete(k),
          run: async (name: string, action: () => Promise<unknown>) => {
            if (runResults.has(name)) return runResults.get(name)
            if (name === 'read and record pending protective release') {
              pendingAttempts += 1
              const firstResult = await action()
              expect(firstResult).toBeTruthy()
              expect(await runEffect(sql`SELECT count(*)::int AS count FROM protection_release_proofs`)).toEqual([
                { count: 1 },
              ])
              expect(await runEffect(readPendingProtectionReleaseCycleId(replayAccountId))).toBeUndefined()
              // Simulate crash/retry after proof commit before ctx.run journals the result.
              pendingAttempts += 1
              const retriedResult = await action()
              runResults.set(name, retriedResult)
              return retriedResult
            }
            const value = await action()
            runResults.set(name, value)
            return value
          },
          sleep: async () => undefined,
          genericSend: (delivery: { service: string; method: string; parameter: unknown; idempotencyKey: string }) =>
            deliveries.push(delivery),
        } as unknown as ObjectContext

        const claimId = `${requestId}:freshness`
        yield* Effect.promise(() => obs.freshness(context, { sourceRevision: revision, rejectedSnapshotHash }))
        expect(pendingAttempts).toBe(2)
        expect(brokerReads).toBe(1)
        expect(durable.has('pending-protection-release')).toBe(false)
        const wakes = deliveries.filter((d) => d.service === 'BaynExecutionController' && d.method === 'wake')
        expect(wakes).toHaveLength(1)
        const committed = yield* readProtectionReleaseReferenceByClaim(replayAccountId, claimId)
        if (committed === undefined) throw new Error('Expected committed proof reference for claim')
        expect(wakes[0]?.idempotencyKey).toBe(`broker-protection-proof:${committed.proofId}`)
        expect(wakes[0]?.parameter).toMatchObject({
          _tag: 'ProtectionRelease',
          sourceRevision: revision,
          eventId: committed.proofId,
          ...committed,
        })
        expect((yield* readCurrentProtectionClose(committed, replayAccountId, 60_000))?.protectionClose.proofId).toBe(
          committed.proofId,
        )

        // (b) Restate replay after ctx.run journals reuses the journaled proof with 0 probe calls.
        const replayDeliveries: typeof deliveries = []
        const replayObs = (
          makeBaynBrokerObservations(
            {
              controllerKey,
              sourceRevision: revision,
              maxAgeMs: 60_000,
              freshnessLeadMs: 30_000,
              operationTimeoutMs: 30_000,
            },
            {
              verifyNotification: () => {
                throw new Error('unexpected verifyNotification')
              },
              activate: async () => undefined,
              recordNotification: async () => ({ covered: false }),
              isNotificationCovered: async () => false,
              isSourceNotificationCovered: async () => false,
              isActivityHeartbeatCovered: async () => false,
              project: async () => {
                throw new Error('unexpected project')
              },
              invalidate: async () => undefined,
              poll: async () => {
                throw new Error('unexpected poll')
              },
              probeProtection: async () => undefined,
              probePendingProtection: async () => {
                throw new Error('must reuse journaled pending protection probe result')
              },
            },
          ) as unknown as {
            object: {
              freshness: (ctx: ObjectContext, candidate: unknown) => Promise<void>
            }
          }
        ).object
        durable.set('observation', {
          sourceRevision: revision,
          epoch: 1,
          sequence: 1,
          captureScheduled: false,
          nextCaptureNotBeforeMs: 0,
          lastSnapshotHash: rejectedSnapshotHash,
          lastObservedAt: utcInstantFromEpochMillis(readMs),
        })
        const replayContext = {
          ...context,
          genericSend: (delivery: (typeof deliveries)[number]) => replayDeliveries.push(delivery),
        } as unknown as ObjectContext
        yield* Effect.promise(() =>
          replayObs.freshness(replayContext, { sourceRevision: revision, rejectedSnapshotHash }),
        )
        const replayWakes = replayDeliveries.filter(
          (d) => d.service === 'BaynExecutionController' && d.method === 'wake',
        )
        expect(replayWakes).toHaveLength(1)
        expect(replayWakes[0]?.idempotencyKey).toBe(`broker-protection-proof:${committed.proofId}`)

        // (c) Wrong claim isolation.
        expect(yield* readProtectionReleaseReferenceByClaim(replayAccountId, 'wrong-claim:freshness')).toBeUndefined()
        let unexpectedProbeCalls = 0
        expect(
          yield* probePendingProtectionRelease(replayAccountId, 'wrong-claim:freshness', () =>
            Effect.sync(() => {
              unexpectedProbeCalls += 1
              return undefined
            }),
          ),
        ).toBeUndefined()
        expect(unexpectedProbeCalls).toBe(0)
        requestId = 'wrong-claim'
        const wrongDeliveries: typeof deliveries = []
        durable.set('observation', {
          sourceRevision: revision,
          epoch: 1,
          sequence: 1,
          captureScheduled: false,
          nextCaptureNotBeforeMs: 0,
          lastSnapshotHash: rejectedSnapshotHash,
          lastObservedAt: utcInstantFromEpochMillis(readMs),
        })
        const wrongRunResults = new Map<string, unknown>()
        const wrongContext = {
          ...context,
          run: async (name: string, action: () => Promise<unknown>) => {
            if (wrongRunResults.has(name)) return wrongRunResults.get(name)
            const value = await action()
            wrongRunResults.set(name, value)
            return value
          },
          genericSend: (delivery: (typeof deliveries)[number]) => wrongDeliveries.push(delivery),
        } as unknown as ObjectContext
        yield* Effect.promise(() => obs.freshness(wrongContext, { sourceRevision: revision, rejectedSnapshotHash }))
        expect(wrongDeliveries.filter((d) => d.method === 'wake')).toHaveLength(0)

        // (d) Wrong account isolation.
        expect(yield* readProtectionReleaseReferenceByClaim('other-account', claimId)).toBeUndefined()
        expect(
          yield* probePendingProtectionRelease('other-account', claimId, () =>
            Effect.sync(() => {
              unexpectedProbeCalls += 1
              return undefined
            }),
          ),
        ).toBeUndefined()
        expect(unexpectedProbeCalls).toBe(0)

        // (e) Wrong cycle isolation.
        expect(yield* readProtectionReleaseReference(replayAccountId, 'f'.repeat(64), claimId)).toBeUndefined()
      }).pipe(Effect.provide(TestClock.layer())),
    )
  })

  test('probePendingProtectionRelease fails closed when broker readback is still working and rejects duplicate claim reservation', async () => {
    await postgres.runtime.runPromise(
      Effect.gen(function* () {
        const { sql, obsStore, basis, readMock, fixtureIntents } = yield* seedProtectionReleaseReadback({
          cancelDelayMs: 5_022,
          earlyCancellation: true,
          reserveClaim: false,
        })
        const workingRead: typeof readMock = {
          ...readMock,
          orderByClientId: (id) =>
            Effect.map(readMock.orderByClientId(id), (result) => ({
              ...result,
              value: {
                ...result.value,
                ...(result.value.legs === undefined
                  ? {}
                  : {
                      legs: result.value.legs.map((leg) => {
                        if (leg.brokerOrderId !== basis.command.brokerOrderId) return leg
                        const { canceledAt: _canceledAt, ...workingLeg } = leg
                        return { ...workingLeg, status: BrokerOrderStatus.New }
                      }),
                    }),
              },
            })),
        }
        let reservations = 0
        const claimId = 'unproven-working-claim:freshness'
        const runProbe = () =>
          probePendingProtectionRelease(replayAccountId, claimId, (cycleId, id) =>
            Effect.gen(function* () {
              const currentBasis = yield* readProtectionReleaseBasis(replayAccountId, cycleId)
              if (currentBasis === undefined) return undefined
              const paidAtMs = yield* obsStore.reserveProtectionRead(
                currentBasis.command,
                id,
                1_800,
                currentBasis.retainedIntents.length,
              )
              if (paidAtMs === undefined) return undefined
              reservations += 1
              const observed = yield* readProtectionRelease(workingRead, currentBasis, 60_000)
              const nextPollNotBeforeMs = Math.ceil(paidAtMs)
              yield* obsStore.settleProtectionRead(id, nextPollNotBeforeMs)
              if (observed._tag !== 'VerifiedProtectionRelease') return { nextPollNotBeforeMs }
              const proofId = yield* recordProtectionReleaseProof(currentBasis, observed, 60_000, id)
              return proofId === undefined
                ? { nextPollNotBeforeMs }
                : { proof: { proofId, cycleId, checkedAt: observed.checkedAt }, nextPollNotBeforeMs }
            }).pipe(Effect.provideService(IntentStore, fixtureIntents)),
          )

        const first = yield* runProbe()
        expect(first?.proof).toBeUndefined()
        expect(first?.nextPollNotBeforeMs).toBeDefined()
        expect(reservations).toBe(1)
        expect(yield* sql`SELECT count(*)::int AS count FROM protection_release_proofs`).toEqual([{ count: 0 }])
        expect(yield* readProtectionReleaseReferenceByClaim(replayAccountId, claimId)).toBeUndefined()

        // Retry with the same claimId finds no retained proof and hits single-use reservation guard.
        const second = yield* runProbe()
        expect(second?.proof).toBeUndefined()
        expect(second?.nextPollNotBeforeMs).toBeUndefined()
        expect(reservations).toBe(1)
        expect(yield* sql`SELECT count(*)::int AS count FROM protection_release_proofs`).toEqual([{ count: 0 }])
      }).pipe(Effect.provide(TestClock.layer())),
    )
  })

  test('fill-free canceled notification preserves proof and keeps pending capture lease held', async () => {
    await postgres.runtime.runPromise(
      Effect.gen(function* () {
        const { sql, obsStore, basis, proof, claimId, readAt, readMs, reconciledAt, revision, stopBrokerOrderId } =
          yield* seedProtectionReleaseReadback({
            cancelDelayMs: 5_022,
            earlyCancellation: true,
            orderIds: {
              profit: '00000000-0000-4000-8000-000000000011',
              stop: '00000000-0000-4000-8000-000000000012',
            },
          })
        const proofId = yield* recordProtectionReleaseProof(basis, proof, 60_000, claimId)
        if (proofId === undefined) throw new Error('Expected recorded protection release proof')
        const equity = basis.trigger.evidence.portfolio.brokerState.account.equityMicros
        yield* sql`INSERT INTO valuations(valuation_id,schema_version,account_id,source_hash,cash_micros,
          long_market_value_micros,short_market_value_micros,equity_micros,as_of)
          VALUES (${'6'.repeat(64)},'bayn.paper-valuation.v1',${replayAccountId},${'5'.repeat(64)},${equity},0,0,${equity},${reconciledAt})`

        const futureAt = utcInstantFromEpochMillis(readMs + 60_000)
        const stagedDoc = {
          cycleId: nativeInput.cycleId,
          expiresAt: futureAt,
          document: {
            submissionCutoffAt: futureAt,
            strategyDecision: {
              commitDeadlineAt: basis.trigger.commitDeadlineAt,
              evidence: { protocol: { maximumQuoteAgeMs: 10_000 } },
            },
            deltaRisk: [{ evaluation: { decision: { expiresAt: futureAt } } }],
            plannerInput: { protectionClose: { proofId, checkedAt: proof.checkedAt } },
          },
        }
        yield* sql`INSERT INTO protection_release_close_plans (proof_id, cycle_id, document)
          VALUES (${proofId}, ${nativeInput.cycleId}, ${sql.json(stagedDoc)})`

        const cancelEventId = 'b'.repeat(64)
        const notification = makeBracketNotification({ basis, readAt, revision })(
          cancelEventId,
          'canceled',
          stopBrokerOrderId,
          { status: 'canceled', canceled_at: readAt, updated_at: readAt },
        )
        yield* sql`INSERT INTO broker_source_events (account_id, event_id, source_revision, received_at, recorded_at, event_kind, session_id, notification)
          VALUES (${replayAccountId}, ${cancelEventId}, ${revision}, ${readAt}::timestamptz, ${readAt}::timestamptz,
            'TradeUpdate', 'session-releaseintegrity', ${JSON.stringify(notification)}::jsonb)`

        const reopen = withCurrentProtectionReleaseProof(
          { proofId, accountId: replayAccountId, cycleId: nativeInput.cycleId },
          60_000,
          (evidence) => Effect.succeed(evidence.readback),
        )
        expect(yield* reopen).toEqual(proof)

        yield* sql`UPDATE broker_observations SET next_poll_not_before = date_trunc('milliseconds', clock_timestamp()) - interval '1 second'
          WHERE account_id = ${replayAccountId}`
        yield* sql`UPDATE simulated_execution_clocks SET observed_at = ${readAt}::timestamptz WHERE account_id = ${replayAccountId}`
        const stillHeld = yield* obsStore.begin('releaseintegrity-still-held-after-cancel', 0)
        expect(stillHeld.status).toBe(BrokerObservationClaimStatus.QuotaWait)
      }).pipe(Effect.provide(TestClock.layer())),
    )
  })

  test('readPendingProtectionReleaseCycleId returns undefined after a partial protective fill', async () => {
    await postgres.runtime.runPromise(
      Effect.gen(function* () {
        const { sql, basis, readMs, levels, revision, stopBrokerOrderId } = yield* seedProtectionReleaseReadback({
          cancelDelayMs: 5_022,
          earlyCancellation: true,
        })
        expect(yield* readPendingProtectionReleaseCycleId(replayAccountId)).toBe(nativeInput.cycleId)
        const fillTime = utcInstantFromEpochMillis(readMs + 50)
        const partialEventId = 'a'.repeat(63) + 'b'
        const notification = makeBracketNotification({ basis, readAt: fillTime, revision })(
          partialEventId,
          'partial_fill',
          stopBrokerOrderId,
          { status: 'partially_filled', filled_qty: '1', updated_at: fillTime },
          { qty: '1', price: String(Number(levels.stopLimitPriceMicros) / 1_000_000) },
        )
        yield* sql`INSERT INTO broker_source_events (account_id, event_id, source_revision, received_at, recorded_at, event_kind, session_id, notification)
          VALUES (${replayAccountId}, ${partialEventId}, ${revision}, ${fillTime}::timestamptz, ${fillTime}::timestamptz,
            'TradeUpdate', 'session-pending-fill', ${JSON.stringify(notification)}::jsonb)`
        expect(yield* readPendingProtectionReleaseCycleId(replayAccountId)).toBeUndefined()
      }).pipe(Effect.provide(TestClock.layer())),
    )
  })

  test('readCurrentProtectionClose runs under a read-only snapshot without contending on WriterFence', async () => {
    await postgres.runtime.runPromise(
      Effect.gen(function* () {
        const { entryDocument } = yield* buildReleaseEntry
        const { sql, basis, proof, claimId, reconciledAt } = yield* seedProtectionReleaseReadback({
          heldStop: true,
          earlyCancellation: true,
          entryDocument,
          orderIds: { profit: 'ro-profit-child', stop: 'ro-stop-child' },
        })
        const proofId = yield* recordProtectionReleaseProof(basis, proof, 60_000, claimId)
        if (proofId === undefined) throw new Error('Expected recorded proof')
        yield* seedReleaseValuation(sql, reconciledAt)

        const ref = { proofId, cycleId: nativeInput.cycleId, checkedAt: proof.checkedAt }

        // Hold the global BAYN exclusive advisory lock on a separate pooled connection to simulate a busy writer.
        yield* Effect.scoped(
          Effect.gen(function* () {
            const conn = yield* sql.reserve
            yield* conn.executeUnprepared('BEGIN', [], undefined)
            yield* Effect.addFinalizer(() => conn.executeUnprepared('ROLLBACK', [], undefined).pipe(Effect.ignore))
            yield* conn.executeUnprepared('SELECT pg_advisory_xact_lock(1111578958, 1)', [], undefined)

            // Mutating/fenced reopen must still fail closed with WriterFenceError('busy').
            const fencedExit = yield* withCurrentProtectionReleaseProof(
              { proofId, cycleId: nativeInput.cycleId, accountId: replayAccountId },
              60_000,
              (evidence) => Effect.succeed(evidence.readback),
            ).pipe(Effect.exit)
            expect(Exit.isFailure(fencedExit)).toBe(true)
            if (Exit.isFailure(fencedExit)) {
              const err = Option.getOrUndefined(Cause.findErrorOption(fencedExit.cause))
              expect(err).toBeInstanceOf(WriterFenceError)
              if (err instanceof WriterFenceError) expect(err.failure).toBe('busy')
            }

            // Read-only readCurrentProtectionClose succeeds cleanly without acquiring WriterFence.
            const closeEvidence = yield* readCurrentProtectionClose(ref, replayAccountId, 60_000)
            expect(closeEvidence?._tag).toBe('ProtectionRelease')
            expect(closeEvidence?.protectionClose.proofId).toBe(proofId)
          }),
        )
      }).pipe(withReleaseProviders),
    )
  })

  test('TX #3 skips duplicate verifyJevPortfolioSources and reuses the single verified release proof while staying fail-closed on tamper, expiry, and post-stage fills', async () => {
    await postgres.runtime.runPromise(
      Effect.gen(function* () {
        const { entryDocument, closePolicy } = yield* buildReleaseEntry
        const {
          sql: baseSql,
          basis,
          proof,
          claimId,
          readAt,
          readMs,
          reconciledAt,
        } = yield* seedProtectionReleaseReadback({
          heldStop: true,
          earlyCancellation: true,
          entryDocument,
          orderIds: { profit: 'tx3-profit-child', stop: 'tx3-stop-child' },
        })
        const proofId = yield* recordProtectionReleaseProof(basis, proof, 60_000, claimId)
        if (proofId === undefined) throw new Error('Expected recorded proof')
        yield* seedReleaseValuation(baseSql, reconciledAt)

        const cycleStore = yield* CycleStore
        const cycle = Option.getOrThrow(yield* cycleStore.read(nativeInput.cycleId))
        const persistedEntryDocument = Option.getOrThrow(yield* cycleStore.readDecisionDocument(nativeInput.cycleId))
        if (persistedEntryDocument.mode !== 'PAPER') throw new Error('Expected execution entry document')
        if (cycle.identity.executionPolicy.schemaVersion !== 'bayn.autonomous-cycle-execution-policy.v3')
          throw new Error('Expected v3 execution policy')
        const ref = { proofId, cycleId: nativeInput.cycleId, checkedAt: proof.checkedAt }
        const closeEvidence = yield* readCurrentProtectionClose(ref, replayAccountId, 60_000)
        if (closeEvidence === undefined) throw new Error('Expected ProtectionRelease close evidence')
        const preparedClose = yield* prepareProtectionClosingExecutionCycleDecision(
          {
            input: {
              accountId: replayAccountId,
              authorityGenerationHash: nativeInput.authorityGenerationHash,
              reconciliationIntervalMs: 1000,
              reconciliationPassTimeoutMs: 1000,
              strategy: retainedRuntime,
              intradayMarketData: closeMarketData,
            },
            preparation: {
              executionModel: fixture.protocol.executionModel,
              executionPolicy: cycle.identity.executionPolicy,
              strategyProtocolHash: cycle.identity.strategyProtocolHash,
            },
            policy: closePolicy,
            cycle,
            entryDocument: persistedEntryDocument,
            closeExpiresAt: cycle.window.executionCloseAt,
            exitTarget: closeEvidence.trigger,
          },
          closeEvidence,
        )
        const closure = yield* Effect.fromResult(
          makeExecutionCycleClosure({
            schemaVersion: 'bayn.paper-cycle-closure.v1',
            cycleId: nativeInput.cycleId,
            entryDecisionHash: persistedEntryDocument.contentHash,
            document: preparedClose.document,
            createdAt: preparedClose.document.createdAt,
            expiresAt: preparedClose.document.expiresAt,
          }),
        )
        const closeIntentId = preparedClose.document.orderedIntentIds[0]
        const closeTarget = preparedClose.document.targetPlan.intentTargets[0]
        const closeRisk = preparedClose.document.deltaRisk[0]
        if (closeIntentId === undefined || closeTarget === undefined || closeRisk === undefined)
          throw new Error('Expected close intent target and risk decision')

        const statements: string[] = []
        const observedSql = new Proxy(baseSql, {
          apply(target, _receiver, args) {
            const statement: Statement<Record<string, unknown>> = Reflect.apply(target, baseSql, args)
            const [query] = statement.compile()
            statements.push(query)
            return statement
          },
        })
        const fence = yield* WriterFence
        const observedClosureStore = yield* ExecutionCycleClosureStore.pipe(
          Effect.provide(
            Layer.fresh(ExecutionCycleClosureStoreLive).pipe(
              Layer.provide(Layer.succeed(PgClient.PgClient, observedSql)),
              Layer.provide(Layer.succeed(WriterFence, fence)),
            ),
          ),
        )
        const observedIntentStore = yield* IntentStore.pipe(
          Effect.provide(
            Layer.fresh(IntentStoreLive).pipe(
              Layer.provide(Layer.succeed(PgClient.PgClient, observedSql)),
              Layer.provide(Layer.succeed(WriterFence, fence)),
            ),
          ),
        )
        const events = makeMutationEventPostgres(observedSql)
        const start = makeMutationStartPostgres(observedSql, fence, events)

        // TX #2: stage the verified protection close plan.
        expect(yield* observedClosureStore.stageProtectionClose!(closure)).toBe(true)

        // Tamper check: mutating the closure bytes while keeping contentHash must roll back on digest mismatch.
        const tamperedClosure = {
          ...closure,
          document: {
            ...closure.document,
            submissionCutoffAt: utcInstantFromEpochMillis(Date.parse(closure.document.submissionCutoffAt) + 1_000),
          },
        }
        const tamperedExit = yield* observedClosureStore.bind(tamperedClosure).pipe(Effect.exit)
        expect(Exit.isFailure(tamperedExit)).toBe(true)
        expect(Option.isNone(yield* observedClosureStore.read(nativeInput.cycleId))).toBe(true)

        // Expiry check: advancing clock past commitDeadlineAt must still reject bind.
        const expiredMs = Date.parse(closeEvidence.trigger.commitDeadlineAt) + 60_000
        yield* TestClock.setTime(expiredMs)
        const expiredExit = yield* observedClosureStore.bind(closure).pipe(Effect.exit)
        expect(Exit.isFailure(expiredExit)).toBe(true)
        if (Exit.isFailure(expiredExit)) {
          expect(Cause.pretty(expiredExit.cause)).toContain(
            'The initial Jev exit evidence expired before durable commitment',
          )
        }
        yield* TestClock.setTime(readMs)

        // TX #3: beginSubmit binds closure, commits closing intent, and verifies admission using a single proof check.
        const closeIntent: Intent = {
          schemaVersion: 'bayn.execution-intent.v5',
          intentId: closeIntentId,
          authorityGenerationHash: nativeInput.authorityGenerationHash,
          strategyName: 'jev',
          cycleId: nativeInput.cycleId,
          decisionHash: closure.document.bindings.strategyDecisionHash,
          policyHash: closure.document.bindings.policyHash,
          accountId: replayAccountId,
          clientOrderId: clientOrderIdForIntentId(closeIntentId),
          symbol: closeTarget.symbol,
          side: closeTarget.side,
          orderType: closeTarget.orderType,
          timeInForce: closeTarget.timeInForce,
          quantityAtoms: closeTarget.quantityAtoms,
          notionalLimitMicros: closeRisk.notionalLimitMicros,
          limitPriceMicros: closeRisk.limitPriceMicros,
          state: IntentState.Planned,
          createdAt: closure.createdAt,
        }
        const approval = closeRisk.evaluation.decision
        const requestBody = yield* Effect.fromResult(orderRequestBody(closeIntent))
        const requestHash = yield* Effect.fromResult(canonicalHashV1Result(requestBody))
        const submitAt = utcInstantFromEpochMillis(readMs + 10)
        yield* baseSql`UPDATE simulated_execution_clocks SET observed_at = ${submitAt}::timestamptz WHERE account_id = ${replayAccountId}`
        statements.length = 0

        const receipt = yield* start.begin(
          MutationOperation.Submit,
          closeIntentId,
          requestHash,
          1_000,
          submitAt,
          undefined,
          true,
          undefined,
          {
            proofId,
            submitExpiresAt: closure.expiresAt,
            bind: observedClosureStore.bind(closure).pipe(
              Effect.andThen(observedIntentStore.commitClosing!(closeIntent, approval)),
              Effect.asVoid,
              Effect.mapError(
                (cause) =>
                  new MutationStoreError({
                    operation: 'begin-submit',
                    failure: 'authority',
                    message: 'bind failed',
                    cause,
                  }),
              ),
            ),
          },
        )
        expect(receipt.started).toBe(true)
        expect(receipt.event.eventType).toBe(MutationEventType.SubmitStarted)

        // Verify TX #3 skipped duplicate verifyJevPortfolioSources queries and ran proof/frontier + broker_observations lock once.
        const inventoryDebitQueries = statements.filter((q) => q.includes('broker_inventory_debits'))
        const be30Queries = statements.filter((q) => q.includes('jev_be30_commands'))
        const proofReadQueries = statements.filter((q) => q.includes('FROM protection_release_proofs AS proof'))
        const frontierQueries = statements.filter((q) =>
          q.includes('FROM authority_state a CROSS JOIN autonomous_cycles c'),
        )
        const obsLocks = statements.filter((q) =>
          q.includes('SELECT account_id FROM broker_observations WHERE account_id = $1 FOR UPDATE'),
        )
        expect(inventoryDebitQueries).toHaveLength(0)
        expect(be30Queries).toHaveLength(0)
        expect(proofReadQueries).toHaveLength(1)
        expect(frontierQueries).toHaveLength(1)
        expect(obsLocks).toHaveLength(1)

        const [admissionRow] = yield* baseSql<{ readonly decision_id: string }>`
          SELECT decision_id FROM execution_decision_admissions WHERE event_id = ${receipt.event.eventId}
        `
        expect(admissionRow?.decision_id).toBe(closure.document.contentHash)
        expect(readAt).toBeDefined()
      }).pipe(withReleaseProviders),
    )
  })

  test('TX #3 admission still catches a racing broker_source_events insert after protectionClose.bind and rolls back closure + intent + mutation', async () => {
    await postgres.runtime.runPromise(
      Effect.gen(function* () {
        const { entryDocument, closePolicy } = yield* buildReleaseEntry
        const {
          sql: baseSql,
          basis,
          proof,
          claimId,
          readAt,
          readMs,
          reconciledAt,
        } = yield* seedProtectionReleaseReadback({
          heldStop: true,
          earlyCancellation: true,
          entryDocument,
          orderIds: { profit: 'race-profit-child', stop: 'race-stop-child' },
        })
        const proofId = yield* recordProtectionReleaseProof(basis, proof, 60_000, claimId)
        if (proofId === undefined) throw new Error('Expected recorded proof')
        yield* seedReleaseValuation(baseSql, reconciledAt)

        const cycleStore = yield* CycleStore
        const cycle = Option.getOrThrow(yield* cycleStore.read(nativeInput.cycleId))
        const persistedEntryDocument = Option.getOrThrow(yield* cycleStore.readDecisionDocument(nativeInput.cycleId))
        if (persistedEntryDocument.mode !== 'PAPER') throw new Error('Expected execution entry document')
        if (cycle.identity.executionPolicy.schemaVersion !== 'bayn.autonomous-cycle-execution-policy.v3')
          throw new Error('Expected v3 execution policy')
        const ref = { proofId, cycleId: nativeInput.cycleId, checkedAt: proof.checkedAt }
        const closeEvidence = yield* readCurrentProtectionClose(ref, replayAccountId, 60_000)
        if (closeEvidence === undefined) throw new Error('Expected ProtectionRelease close evidence')
        const preparedClose = yield* prepareProtectionClosingExecutionCycleDecision(
          {
            input: {
              accountId: replayAccountId,
              authorityGenerationHash: nativeInput.authorityGenerationHash,
              reconciliationIntervalMs: 1000,
              reconciliationPassTimeoutMs: 1000,
              strategy: retainedRuntime,
              intradayMarketData: closeMarketData,
            },
            preparation: {
              executionModel: fixture.protocol.executionModel,
              executionPolicy: cycle.identity.executionPolicy,
              strategyProtocolHash: cycle.identity.strategyProtocolHash,
            },
            policy: closePolicy,
            cycle,
            entryDocument: persistedEntryDocument,
            closeExpiresAt: cycle.window.executionCloseAt,
            exitTarget: closeEvidence.trigger,
          },
          closeEvidence,
        )
        const closure = yield* Effect.fromResult(
          makeExecutionCycleClosure({
            schemaVersion: 'bayn.paper-cycle-closure.v1',
            cycleId: nativeInput.cycleId,
            entryDecisionHash: persistedEntryDocument.contentHash,
            document: preparedClose.document,
            createdAt: preparedClose.document.createdAt,
            expiresAt: preparedClose.document.expiresAt,
          }),
        )
        const closeIntentId = preparedClose.document.orderedIntentIds[0]
        const closeTarget = preparedClose.document.targetPlan.intentTargets[0]
        const closeRisk = preparedClose.document.deltaRisk[0]
        if (closeIntentId === undefined || closeTarget === undefined || closeRisk === undefined)
          throw new Error('Expected close intent target and risk decision')

        const closureStore = yield* ExecutionCycleClosureStore
        const intentStore = yield* IntentStore
        const fence = yield* WriterFence
        const events = makeMutationEventPostgres(baseSql)
        const start = makeMutationStartPostgres(baseSql, fence, events)

        expect(yield* closureStore.stageProtectionClose!(closure)).toBe(true)

        const closeIntent: Intent = {
          schemaVersion: 'bayn.execution-intent.v5',
          intentId: closeIntentId,
          authorityGenerationHash: nativeInput.authorityGenerationHash,
          strategyName: 'jev',
          cycleId: nativeInput.cycleId,
          decisionHash: closure.document.bindings.strategyDecisionHash,
          policyHash: closure.document.bindings.policyHash,
          accountId: replayAccountId,
          clientOrderId: clientOrderIdForIntentId(closeIntentId),
          symbol: closeTarget.symbol,
          side: closeTarget.side,
          orderType: closeTarget.orderType,
          timeInForce: closeTarget.timeInForce,
          quantityAtoms: closeTarget.quantityAtoms,
          notionalLimitMicros: closeRisk.notionalLimitMicros,
          limitPriceMicros: closeRisk.limitPriceMicros,
          state: IntentState.Planned,
          createdAt: closure.createdAt,
        }
        const approval = closeRisk.evaluation.decision
        const requestBody = yield* Effect.fromResult(orderRequestBody(closeIntent))
        const requestHash = yield* Effect.fromResult(canonicalHashV1Result(requestBody))
        const submitAt = utcInstantFromEpochMillis(readMs + 10)
        yield* baseSql`UPDATE simulated_execution_clocks SET observed_at = ${submitAt}::timestamptz WHERE account_id = ${replayAccountId}`

        // Inject a racing broker_source_events insert on an independent connection immediately after protection.bind
        // (matching intraday-replay's partial-exit-reentry-protection-admission-race).
        yield* Effect.scoped(
          Effect.gen(function* () {
            const raceConn = yield* baseSql.reserve
            const exit = yield* start
              .begin(
                MutationOperation.Submit,
                closeIntentId,
                requestHash,
                1_000,
                submitAt,
                undefined,
                true,
                undefined,
                {
                  proofId,
                  submitExpiresAt: closure.expiresAt,
                  bind: closureStore.bind(closure).pipe(
                    Effect.andThen(intentStore.commitClosing!(closeIntent, approval)),
                    Effect.andThen(
                      raceConn.executeUnprepared(
                        "INSERT INTO broker_source_events (account_id, event_id, source_revision, received_at, event_kind) VALUES ($1, $2, $3, $4::timestamptz, 'LEGACY_RECEIPT')",
                        [replayAccountId, 'c'.repeat(64), 'a'.repeat(40), readAt],
                        undefined,
                      ),
                    ),
                    Effect.asVoid,
                    Effect.mapError(
                      (cause) =>
                        new MutationStoreError({
                          operation: 'begin-submit',
                          failure: 'authority',
                          message: 'bind failed',
                          cause,
                        }),
                    ),
                  ),
                },
              )
              .pipe(Effect.exit)
            expect(Exit.isFailure(exit)).toBe(true)
            const [rollback] = yield* baseSql<{
              readonly intent: boolean
              readonly closure: boolean
              readonly start: boolean
            }>`
              SELECT
                EXISTS(SELECT 1 FROM intents WHERE intent_id = ${closeIntentId}) AS intent,
                EXISTS(SELECT 1 FROM autonomous_cycle_paper_closures WHERE cycle_id = ${nativeInput.cycleId}) AS closure,
                EXISTS(SELECT 1 FROM mutation_events WHERE intent_id = ${closeIntentId}) AS start
            `
            expect(rollback).toEqual({ intent: false, closure: false, start: false })
          }),
        )
      }).pipe(withReleaseProviders),
    )
  })

  test('staged bind still rejects when a post-stage broker event invalidates the protection release frontier', async () => {
    await postgres.runtime.runPromise(
      Effect.gen(function* () {
        const { entryDocument, closePolicy } = yield* buildReleaseEntry
        const { sql, basis, proof, claimId, readAt, reconciledAt, levels } = yield* seedProtectionReleaseReadback({
          heldStop: true,
          earlyCancellation: true,
          entryDocument,
          orderIds: { profit: 'inv-profit-child', stop: 'inv-stop-child' },
        })
        const proofId = yield* recordProtectionReleaseProof(basis, proof, 60_000, claimId)
        if (proofId === undefined) throw new Error('Expected recorded proof')
        yield* seedReleaseValuation(sql, reconciledAt)

        const cycleStore = yield* CycleStore
        const cycle = Option.getOrThrow(yield* cycleStore.read(nativeInput.cycleId))
        const persistedEntryDocument = Option.getOrThrow(yield* cycleStore.readDecisionDocument(nativeInput.cycleId))
        if (persistedEntryDocument.mode !== 'PAPER') throw new Error('Expected execution entry document')
        if (cycle.identity.executionPolicy.schemaVersion !== 'bayn.autonomous-cycle-execution-policy.v3')
          throw new Error('Expected v3 execution policy')
        const ref = { proofId, cycleId: nativeInput.cycleId, checkedAt: proof.checkedAt }
        const closeEvidence = yield* readCurrentProtectionClose(ref, replayAccountId, 60_000)
        if (closeEvidence === undefined) throw new Error('Expected ProtectionRelease close evidence')
        const preparedClose = yield* prepareProtectionClosingExecutionCycleDecision(
          {
            input: {
              accountId: replayAccountId,
              authorityGenerationHash: nativeInput.authorityGenerationHash,
              reconciliationIntervalMs: 1000,
              reconciliationPassTimeoutMs: 1000,
              strategy: retainedRuntime,
              intradayMarketData: closeMarketData,
            },
            preparation: {
              executionModel: fixture.protocol.executionModel,
              executionPolicy: cycle.identity.executionPolicy,
              strategyProtocolHash: cycle.identity.strategyProtocolHash,
            },
            policy: closePolicy,
            cycle,
            entryDocument: persistedEntryDocument,
            closeExpiresAt: cycle.window.executionCloseAt,
            exitTarget: closeEvidence.trigger,
          },
          closeEvidence,
        )
        const closure = yield* Effect.fromResult(
          makeExecutionCycleClosure({
            schemaVersion: 'bayn.paper-cycle-closure.v1',
            cycleId: nativeInput.cycleId,
            entryDecisionHash: persistedEntryDocument.contentHash,
            document: preparedClose.document,
            createdAt: preparedClose.document.createdAt,
            expiresAt: preparedClose.document.expiresAt,
          }),
        )
        const closureStore = yield* ExecutionCycleClosureStore
        expect(yield* closureStore.stageProtectionClose!(closure)).toBe(true)

        // Inject a post-stage broker order event that violates the release frontier before bind runs.
        yield* insertProtectionOrderEvent(
          sql,
          '9'.repeat(64),
          999,
          readAt,
          basis.command.intentId,
          'inv-stop-child',
          '1000000000',
          levels,
          'PARTIALLY_FILLED',
          { parent: proof.root.value.brokerOrderId, filled: '500000000' },
        )

        const rejected = yield* closureStore.bind(closure).pipe(Effect.exit)
        expect(Exit.isFailure(rejected)).toBe(true)
        if (Exit.isFailure(rejected)) {
          expect(Cause.pretty(rejected.cause)).toContain(
            'Jev closure requires the current proof of its own cancellation',
          )
        }
        expect(Option.isNone(yield* closureStore.read(nativeInput.cycleId))).toBe(true)
      }).pipe(withReleaseProviders),
    )
  })

  test('beginProtectionCancel avoids TOAST detoasting on v2+ shadow decision metadata and falls back on legacy v1 rows', async () => {
    await postgres.runtime.runPromise(
      Effect.gen(function* () {
        const { portfolio, managed } = yield* seedManagedPosition({ nativeProtection: 'strategy' })
        const cycle = Option.getOrThrow(yield* (yield* CycleStore).read(nativeInput.cycleId))
        const management = yield* evaluateJevPositionManagement({
          cycle,
          entryDecisionHash: portfolio.entryDecisionHash,
          authorityGenerationHash: nativeInput.authorityGenerationHash,
          protocol: fixture.protocol,
          calendar: managed.snapshot.manifest.calendar,
          brokerState: portfolio.brokerState,
          marketData: {
            check: Effect.void,
            verifyReference: fixtureStreamingReference,
            loadSnapshot: (query: Parameters<IntradayMarketDataService['loadSnapshot']>[0]) =>
              Effect.succeed(
                streamingFixtureFromRaw(
                  makeIntradayMomentumTestSnapshot(
                    fixture.protocol,
                    { ...query, archiveWatermarks: [] },
                    { AAPL: 0.08 },
                  ),
                  query,
                ).snapshot,
              ),
          },
        })
        if (management._tag !== 'Exit') throw new Error('Expected verified exit trigger')
        const intentId = portfolio.entryIntentIds[0]
        const levels = portfolio.exitPolicy.plans['AAPL']?.levels
        if (intentId === undefined || levels === undefined) throw new Error('Expected immutable protection')

        const sql = yield* PgClient.PgClient
        const store = yield* IntentStore
        const brokerOrderId = 'toast-protective-child'
        const observedAt = management.target.observedAt
        const providerUpdatedAt = Result.getOrThrow(sourceTimestamp(observedAt))
        const orderEventId = '7'.repeat(64)
        yield* sql.withTransaction(
          Effect.gen(function* () {
            yield* sql`INSERT INTO broker_events(event_id,schema_version,content_hash,event_kind,broker,account_id,
              source_event_id,source_sequence,occurred_at,observed_at)
              VALUES(${orderEventId},'bayn.paper-broker-event.v1',${orderEventId},'ORDER','ALPACA',${replayAccountId},
                ${`order:${brokerOrderId}:${providerUpdatedAt}`},100,${observedAt},${observedAt})`
            yield* sql`INSERT INTO orders(event_id,account_id,schema_version,broker_order_id,client_order_id,intent_id,
              symbol,side,order_type,time_in_force,quantity_atoms,filled_quantity_atoms,limit_price_micros,stop_price_micros,status,
              broker_updated_at)
              VALUES(${orderEventId},${replayAccountId},'bayn.order.v3',${brokerOrderId},'toast-protective-child-client',${intentId},
                'AAPL','SELL','STOP_LIMIT','DAY',5000000000,0,${levels.stopLimitPriceMicros},${levels.stopPriceMicros},'NEW',
                ${providerUpdatedAt})`
          }),
        )

        // Pad autonomous_cycle_shadow_decisions.document to ~2 MB so PostgreSQL stores it in TOAST,
        // and regenerate execution_shadow_decision_metadata (v3) from the padded document.
        const [existingDecision] = yield* sql<{
          readonly decision_hash: string
          readonly schema_version: string
          readonly created_at: Date
          readonly document: Record<string, unknown>
        }>`
          SELECT decision_hash, schema_version, created_at, document
          FROM autonomous_cycle_shadow_decisions
          WHERE cycle_id = ${nativeInput.cycleId}
        `
        if (existingDecision === undefined) throw new Error('Expected seeded shadow decision')
        const bigPadding = Array.from({ length: 8_000 }, (_, i) => ({
          k: i,
          s: 'AAPL',
          v: Result.getOrThrow(canonicalHashV1Result({ pad: i, tag: 'toast-pad' })),
        }))
        const paddedDoc = { ...existingDecision.document, _toastPadding: bigPadding }
        yield* sql.withTransaction(
          Effect.gen(function* () {
            yield* sql`ALTER TABLE autonomous_cycle_shadow_decisions DISABLE TRIGGER ALL`
            yield* sql`ALTER TABLE execution_shadow_decision_metadata DISABLE TRIGGER ALL`
            yield* sql`
              UPDATE autonomous_cycle_shadow_decisions
              SET document = ${sql.json(paddedDoc)}::jsonb
              WHERE cycle_id = ${nativeInput.cycleId}
            `
            yield* sql`
              DELETE FROM execution_shadow_decision_metadata
              WHERE cycle_id = ${nativeInput.cycleId}
            `
            yield* sql`
              SELECT insert_execution_shadow_decision_metadata(
                ${nativeInput.cycleId},
                ${existingDecision.decision_hash},
                ${existingDecision.schema_version},
                ${existingDecision.created_at.toISOString()}::timestamptz,
                ${sql.json(paddedDoc)}::jsonb
              )
            `
            yield* sql`ALTER TABLE execution_shadow_decision_metadata ENABLE TRIGGER ALL`
            yield* sql`ALTER TABLE autonomous_cycle_shadow_decisions ENABLE TRIGGER ALL`
          }),
        )

        const [docSize] = yield* sql<{ readonly bytes: string }>`
          SELECT pg_column_size(document)::text AS bytes
          FROM autonomous_cycle_shadow_decisions
          WHERE cycle_id = ${nativeInput.cycleId}
        `
        expect(Number(docSize?.bytes ?? '0')).toBeGreaterThan(200_000)

        const readToastBlocks = () =>
          sql`SELECT pg_stat_force_next_flush()`.pipe(
            Effect.andThen(
              sql<{ readonly toast_total: string }>`
                SELECT (COALESCE(SUM(toast_blks_read), 0) + COALESCE(SUM(toast_blks_hit), 0))::text AS toast_total
                FROM pg_statio_user_tables
                WHERE relname = 'autonomous_cycle_shadow_decisions'
              `,
            ),
            Effect.map((rows) => Number(rows[0]?.toast_total ?? '0')),
          )

        yield* sql`INSERT INTO simulated_execution_clocks(account_id, source_manifest_hash, observed_at)
          VALUES (${replayAccountId}, ${'f'.repeat(64)}, ${observedAt}::timestamptz)
          ON CONFLICT (account_id) DO UPDATE SET observed_at = EXCLUDED.observed_at`

        // 1. Mismatched exitPolicy rejects with 0 TOAST reads on v2+ metadata.
        const targetPortfolio = management.target.evidence.portfolio
        if (targetPortfolio.purpose !== JevPurpose.Manage) throw new Error('Expected managed portfolio')
        const toastBeforeMismatch = yield* readToastBlocks()
        const mismatched = yield* store.beginProtectionCancel(intentId, brokerOrderId, observedAt, {
          ...management.target,
          evidence: {
            ...management.target.evidence,
            portfolio: {
              ...targetPortfolio,
              exitPolicy: { ...targetPortfolio.exitPolicy, plans: {} },
            },
          },
        })
        const toastAfterMismatch = yield* readToastBlocks()
        expect(mismatched._tag).toBe('NotEligible')
        expect(toastAfterMismatch - toastBeforeMismatch).toBe(0)

        // 2. Valid exitTarget admits with 0 TOAST reads on v2+ metadata.
        const toastBeforeAdmit = yield* readToastBlocks()
        const admitted = yield* store.beginProtectionCancel(intentId, brokerOrderId, observedAt, management.target)
        const toastAfterAdmit = yield* readToastBlocks()
        expect(admitted._tag).toBe('New')
        expect(toastAfterAdmit - toastBeforeAdmit).toBe(0)

        // 3. Legacy v1 fallback: downgrade metadata_version to 1 and verify fallback still validates via document on a fresh order.
        const legacyOrderId = 'toast-protective-child-v1'
        const legacyEventId = '8'.repeat(64)
        yield* sql.withTransaction(
          Effect.gen(function* () {
            yield* sql`INSERT INTO broker_events(event_id,schema_version,content_hash,event_kind,broker,account_id,
              source_event_id,source_sequence,occurred_at,observed_at)
              VALUES(${legacyEventId},'bayn.paper-broker-event.v1',${legacyEventId},'ORDER','ALPACA',${replayAccountId},
                ${`order:${legacyOrderId}:${providerUpdatedAt}`},101,${observedAt},${observedAt})`
            yield* sql`INSERT INTO orders(event_id,account_id,schema_version,broker_order_id,client_order_id,intent_id,
              symbol,side,order_type,time_in_force,quantity_atoms,filled_quantity_atoms,limit_price_micros,stop_price_micros,status,
              broker_updated_at)
              VALUES(${legacyEventId},${replayAccountId},'bayn.order.v3',${legacyOrderId},'toast-protective-child-v1-client',${intentId},
                'AAPL','SELL','STOP_LIMIT','DAY',5000000000,0,${levels.stopLimitPriceMicros},${levels.stopPriceMicros},'NEW',
                ${providerUpdatedAt})`
            yield* sql`ALTER TABLE execution_shadow_decision_metadata DISABLE TRIGGER ALL`
            yield* sql`
              UPDATE execution_shadow_decision_metadata
              SET metadata_version = 1
              WHERE cycle_id = ${nativeInput.cycleId}
            `
            yield* sql`ALTER TABLE execution_shadow_decision_metadata ENABLE TRIGGER ALL`
          }),
        )
        const legacyMismatch = yield* store.beginProtectionCancel(intentId, legacyOrderId, observedAt, {
          ...management.target,
          evidence: {
            ...management.target.evidence,
            portfolio: {
              ...targetPortfolio,
              exitPolicy: { ...targetPortfolio.exitPolicy, plans: {} },
            },
          },
        })
        expect(legacyMismatch._tag).toBe('NotEligible')
        const legacyAdmit = yield* store.beginProtectionCancel(intentId, legacyOrderId, observedAt, management.target)
        expect(legacyAdmit._tag).toBe('New')
      }).pipe(atObservation),
    )
  })
}, true)

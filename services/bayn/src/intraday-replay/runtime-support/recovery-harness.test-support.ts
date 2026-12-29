import { expect } from 'bun:test'
import { Clock, Context, Deferred, Effect, Result } from 'effect'
import { TestClock } from 'effect/testing'

import { BrokerRead } from '../../broker/alpaca/model'
import { BrokerReadError, BrokerReadErrorKind } from '../../broker/alpaca/failures'
import { classifyCancelResponse, prepareCancel } from '../../broker/alpaca-mutations/decisions'
import { recoverTerminalGenerationToObserve } from '../../blocked-generation-recovery'
import { makeGenerationCycleDriver } from '../../composition/generation-cycle'
import { makeTradingEngine } from '../../composition/trading-engine'
import { CycleStore } from '../../cycle/store/model'
import { ExecutionCycleClosureStore } from '../../db/execution-cycle-closure'
import {
  AuthorityGenerationStore,
  AuthorityRestrictionStore,
  BrokerEventStore,
  FillAccountingStore,
  ReconciliationStore,
  ValuationStore,
} from '../../db/execution-store/contract'
import { PersistedCapitalGrantStore } from '../../db/persisted-capital-grant'
import { readFinalExecutionRiskContext, verifyBrokerStateVersion } from '../../db/reconciliation'
import { DecisionConstruction } from '../../decision-construction'
import { operationalError } from '../../errors'
import { BrokerAccess, grantedCapitalAuthority, makeExecutionAuthority } from '../../execution/authority'
import { Authority, KillState } from '../../execution/contracts'
import { BlockedCycleIntentStore } from '../../execution/intents/blocked-cycle'
import { IntentStore } from '../../execution/intents/domain'
import { capitalGrantFromLegacyGeneration, capitalGrantKey } from '../../execution/mandate'
import { MutationStore } from '../../execution/mutations/model'
import { WriterFence } from '../../execution/writer-fence'
import { JevBatchStore } from '../../jev/batch-evaluation'
import { JevClient } from '../../jev/client'
import { EntryInferenceJournal } from '../../jev/entry-inference'
import { JevEvaluationStore } from '../../jev/evaluation'
import { JevPositionStore } from '../../jev/portfolio'
import { CandidateObservationStore } from '../../observe-composition/candidate-observation'
import { constructExecutionDecision, constructObserveShadowDecision } from '../../shadow-decision'
import { currentUtcInstant, utcInstantFromEpochMillis } from '../../time'
import { buildResearchMutationCycleDecision } from '../decision-builder'
import { makeRecoveryClockFixture } from '../recovery-clock.test-support'
import type { RuntimeScenarioContext } from './harness.test-support'

export const makeRecoveryScenarioHarness = (ctx: RuntimeScenarioContext) =>
  Effect.gen(function* () {
    const {
      flags: { scenario, acceptedCancel },
      prepared: { strategyRuntime, accountId, config },
      sql,
      clock,
      broker,
      runtimeInput,
      runtime,
    } = ctx

    const advanceBy = (ms: number) =>
      Effect.gen(function* () {
        const next = (yield* Clock.currentTimeMillis) + ms
        yield* clock.advanceTo(utcInstantFromEpochMillis(next))
        yield* TestClock.setTime(next)
      })
    const store = runtime.store
    const fence = yield* WriterFence
    const intents = yield* IntentStore
    const mutations = runtime.mutations
    const blockedIntents = yield* BlockedCycleIntentStore
    const closures = yield* ExecutionCycleClosureStore
    const grants = yield* PersistedCapitalGrantStore
    const readAuthority = store.authorityGeneration.readAuthorityState
    if (readAuthority === undefined) throw new Error('Missing durable authority reader')
    const resources = Context.make(BrokerRead, broker.read).pipe(
      Context.add(DecisionConstruction, {
        observe: constructObserveShadowDecision,
        execution: constructExecutionDecision,
      }),
      Context.add(CycleStore, runtime.cycleStore),
      Context.add(BrokerEventStore, store.events),
      Context.add(FillAccountingStore, store.accounting),
      Context.add(ValuationStore, store.valuation),
      Context.add(ReconciliationStore, store.reconciliation),
      Context.add(AuthorityGenerationStore, store.authorityGeneration),
      Context.add(AuthorityRestrictionStore, store.authorityRestriction),
      Context.add(WriterFence, fence),
      Context.add(IntentStore, intents),
      Context.add(MutationStore, mutations),
      Context.add(JevClient, yield* JevClient),
      Context.add(CandidateObservationStore, yield* CandidateObservationStore),
      Context.add(EntryInferenceJournal, yield* EntryInferenceJournal),
      Context.add(JevEvaluationStore, yield* JevEvaluationStore),
      Context.add(JevBatchStore, yield* JevBatchStore),
      Context.add(JevPositionStore, yield* JevPositionStore),
    )
    const asOperational = (cause: unknown) =>
      operationalError({
        component: 'strategy',
        operation: 'recovery-proof',
        message: 'Recovery proof operation failed',
        cause,
      })
    const recoveryClock = yield* makeRecoveryClockFixture(advanceBy(1))
    const reconcile = recoveryClock.reconcile(runtime.reconcile).pipe(Effect.mapError(asOperational))
    const settle = recoverTerminalGenerationToObserve({
      accountId,
      blockedIntents,
      authorityStore: {
        ...store.authorityGeneration,
        ensureAuthorityGeneration: (request) =>
          recoveryClock.authority(store.authorityGeneration.ensureAuthorityGeneration(request)),
      },
      writerFence: fence,
      reconcileAfterSettlement: reconcile,
    }).pipe(
      Effect.tapError((error) =>
        error.message !== 'terminal generation OBSERVE rollover failed'
          ? Effect.void
          : sql`SELECT
          to_char(${clock.now} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS database_clock,
          to_char(state.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS authority_updated_at,
          to_char(reconciliation.reconciled_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS reconciled_at
        FROM authority_state AS state
        LEFT JOIN LATERAL (
          SELECT reconciled_at FROM reconciliations WHERE account_id = ${accountId}
          ORDER BY reconciled_at DESC, reconciliation_id COLLATE "C" DESC LIMIT 1
        ) AS reconciliation ON true
        WHERE state.singleton`.pipe(
              Effect.flatMap((timestamps) =>
                Effect.logWarning('Recovery fixture clock evidence sampled after failure').pipe(
                  Effect.annotateLogs({ scenario, timestamps }),
                ),
              ),
              Effect.ignoreCause,
            ),
      ),
    )
    const reconciliationConflicts = new Set<string>()
    const cancelRecoveryCalls = { submit: 0, cancel: 0, lookup: 0 }
    const recoveryRead = {
      ...broker.read,
      orderByClientId: (clientOrderId: string) =>
        Effect.gen(function* () {
          cancelRecoveryCalls.lookup += 1
          if (cancelRecoveryCalls.cancel > 0) {
            expect(yield* readAuthority.pipe(Effect.orDie)).toMatchObject({
              generationHash: runtime.authorityGenerationHash,
              effective: Authority.Observe,
              kill: KillState.Active,
            })
            expect(
              yield* sql`SELECT count(*)::int AS count FROM intents WHERE state='TERMINAL'`.pipe(Effect.orDie),
            ).toEqual([{ count: 0 }])
            expect(
              yield* sql`SELECT status,
              EXISTS(SELECT 1 FROM jsonb_array_elements(discrepancies) d WHERE d->>'kind'='MUTATION') AS unresolved
              FROM reconciliations WHERE account_id=${accountId}
              ORDER BY reconciled_at DESC, reconciliation_id COLLATE "C" DESC LIMIT 1`.pipe(Effect.orDie),
            ).toEqual([{ status: 'DISCREPANCY', unresolved: true }])
          }
          if (scenario === 'accepted-cancel-lookup-failed')
            return yield* new BrokerReadError({
              operation: 'order-by-client-id',
              kind: BrokerReadErrorKind.Transport,
              message: 'Injected cancel recovery lookup failure',
              retryable: true,
            })
          return yield* broker.read.orderByClientId(clientOrderId)
        }),
    }
    const cancelRecoveryBroker = {
      ...broker.mutation,
      submit: (...args: Parameters<typeof broker.mutation.submit>) =>
        Effect.sync(() => {
          cancelRecoveryCalls.submit += 1
        }).pipe(Effect.andThen(broker.mutation.submit(...args))),
      cancel: (brokerOrderId: string) =>
        Effect.gen(function* () {
          cancelRecoveryCalls.cancel += 1
          if (scenario !== 'accepted-cancel-open') return yield* broker.mutation.cancel(brokerOrderId)
          // The simulated endpoint acknowledges the request while the simulated order remains working.
          // A successful DELETE response alone must never be treated as a terminal order observation.
          return yield* Effect.fromResult(
            classifyCancelResponse({
              ...Result.getOrThrow(prepareCancel(brokerOrderId)),
              status: 204,
              requestId: 'accepted-cancel-open-fixture',
              observedAt: yield* currentUtcInstant,
            }),
          )
        }),
    }
    let lostResponses = 0
    const submitResponseLost = yield* Deferred.make<void>()
    const openGeneration = (generationHash: string, mode: 'Mutation' | 'CloseOnly', loseResponse = false) =>
      Effect.gen(function* () {
        const generation = yield* store.authorityGeneration.readResearchAuthorityGeneration(generationHash)
        if (generation === undefined || config.execution.brokerIdentity === undefined)
          throw new Error('Missing recovery generation')
        const authority = yield* Effect.fromResult(
          makeExecutionAuthority({
            observedAt: utcInstantFromEpochMillis(yield* Clock.currentTimeMillis),
            brokerIdentity: config.execution.brokerIdentity,
            brokerAccess: BrokerAccess.Mutation,
            capitalAuthority: grantedCapitalAuthority(generationHash),
            strategy: strategyRuntime.provenance.strategy,
          }),
        )
        const engine = yield* makeTradingEngine({
          buildDecision: buildResearchMutationCycleDecision,
          authority,
          riskPolicyHash: generation.riskPolicyHash,
          executionMode: mode,
          cycle: {
            accountId,
            authorityGenerationHash: generationHash,
            strategy: strategyRuntime,
            intradayMarketData: runtime.marketData,
            executionCycleClosureStore: closures,
            blockedCycleIntentStore: blockedIntents,
            reconciliationIntervalMs: loseResponse ? 3000 : config.operationTimeoutMs,
            reconciliationPassTimeoutMs: loseResponse ? 3000 : config.operationTimeoutMs,
          },
          execution: {
            currentUtcInstant,
            brokerRead: acceptedCancel ? recoveryRead : broker.read,
            brokerMutation: loseResponse
              ? {
                  ...broker.mutation,
                  submit: (...args) =>
                    broker.mutation.submit(...args).pipe(
                      Effect.andThen(
                        Effect.sync(() => {
                          lostResponses += 1
                        }),
                      ),
                      Effect.andThen(Deferred.succeed(submitResponseLost, undefined)),
                      Effect.andThen(Effect.never),
                    ),
                }
              : acceptedCancel
                ? cancelRecoveryBroker
                : broker.mutation,
            intentStore: intents,
            mutationStore: mutations,
            writerFence: fence,
            persistedCapitalGrants: grants,
            verifyBrokerStateVersion: (version, intentId, requireCryptoEntryFeeBound) =>
              verifyBrokerStateVersion(sql, accountId, version, intentId, requireCryptoEntryFeeBound).pipe(
                Effect.tapError((cause) =>
                  Effect.sync(() => {
                    if (
                      cause._tag === 'ReconciliationStoreError' &&
                      cause.message === 'cached broker reconciliation version changed before submit'
                    )
                      reconciliationConflicts.add(intentId)
                  }),
                ),
              ),
            readFinalExecutionRiskContext: (at, committedTripleRiskIntentId) =>
              readFinalExecutionRiskContext(sql, accountId, at, undefined, committedTripleRiskIntentId),
          },
        })
        const startup = yield* engine.startCycle({
          cycleBindingId: capitalGrantKey(capitalGrantFromLegacyGeneration(generation)),
          recordPass: runtimeInput.recordPass,
        })
        const driver = yield* startup.pipe(Effect.provideContext(resources))
        const owned = yield* makeGenerationCycleDriver(
          {
            generationHash,
            mode,
            readAuthority: readAuthority.pipe(Effect.mapError(asOperational)),
            reconcileWhenHeld: reconcile,
            settle,
          },
          driver,
        )
        return {
          needsRebind: owned.needsRebind,
          program: engine.executionProgram,
          advance: owned.driver.advance.pipe(Effect.provideContext(resources)),
        }
      })

    return {
      advanceBy,
      store,
      intents,
      mutations,
      readAuthority,
      reconcile,
      settle,
      reconciliationConflicts,
      cancelRecoveryCalls,
      getLostResponses: () => lostResponses,
      submitResponseLost,
      openGeneration,
    }
  })

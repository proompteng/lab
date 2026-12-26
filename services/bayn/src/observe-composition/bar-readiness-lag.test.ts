import { expect, test } from 'bun:test'
import { Cause, Effect, Exit, Logger, Option, Result } from 'effect'
import { TestClock } from 'effect/testing'

import { BrokerEnvironment } from '../broker/identity'
import { BrokerRead } from '../broker/alpaca/model'
import { CycleState, CycleTerminalReason } from '../cycle/model'
import { CycleDecisionBuildError } from '../cycle/runner/model'
import { CycleStore } from '../cycle/store/model'
import { unusedEntryExpiresAt } from '../cycle/entry-admission'
import { DecisionReadinessReason } from '../cycle/runner/readiness'
import { Authority } from '../execution/contracts'
import { strategyExecutionRiskPolicy } from '../execution/risk-policy'
import { WriterFence } from '../execution/writer-fence'
import { canonicalHashV1Result } from '../hash'
import { nativeJevCycleDraft } from '../jev/native.test-support'
import { decodeJevPortfolio, JevPurpose } from '../jev/portfolio'
import { candidateJevProtocolV59Document, jevBehaviorHash } from '../jev/protocol'
import { xenonEntryFixture } from '../jev/xenon-entry.test-support'
import { regularEquitySessions } from '../market-hours'
import { activeStrategyName, makeJevStrategyRuntime } from '../strategy'
import { provenance } from '../testing/runtime-fixtures'
import { makeRuntimeProvenanceResult } from '../contracts'
import {
  cycleStoreFixture,
  noProtection,
  withFixtureIntentStore,
  withFixtureMutationStore,
} from '../testing/execution-stores.test-support'
import { utcInstantFromEpochMillis } from '../time'
import { prepareObserveDecisionReads, readObserveDecisionFacts } from './decision-builder'
import { compileObserveStrategyDecision, prepareExecutionSessionBinding } from './decision-builder/entry-observation'
import {
  accountId,
  calendarRead,
  cycle,
  decisionBrokerRead,
  decodeFixtureCycle,
  evaluatedAt,
  executionLifecycleFixture,
  fixtureRecoveryDriver,
  generationHash,
  heldPosition,
  makeExactReconciliationServices,
  provideJevTestServices,
  reconciliationProjectionFixture,
  reconciliationResultAt,
  withEmptyCandidateObservations,
  withExecutionStores,
} from './observe-composition-harness.test-support'

const makeXenonV59Runtime = () =>
  makeJevStrategyRuntime(
    candidateJevProtocolV59Document,
    Result.getOrThrow(
      makeRuntimeProvenanceResult({
        ...provenance,
        strategy: {
          name: activeStrategyName,
          behaviorHash: jevBehaviorHash,
          parameterHash: Result.getOrThrow(canonicalHashV1Result(candidateJevProtocolV59Document)),
          parameterSchemaVersion: candidateJevProtocolV59Document.schemaVersion,
        },
      }),
    ),
  )

test('flat Xenon v59 abstention finalizes instead of waiting past next bar when lease cannot cover next inference', async () => {
  const x = xenonEntryFixture(true, 1)
  const session = regularEquitySessions(x.snapshot.manifest.calendar as Exclude<typeof x.snapshot.manifest.calendar, { readonly schedule: 'CONTINUOUS' }>).find(
    (entry) => entry.date === x.draft.identity.executionSessionDate,
  )!
  const decidedAtMs = Date.parse(session.openAt) + 2 * 60_000 + 2_000 // m=1 close + 2s
  const decidedAt = utcInstantFromEpochMillis(decidedAtMs)
  const strategy = makeXenonV59Runtime()
  const policy = Result.getOrThrow(strategyExecutionRiskPolicy(accountId, strategy, BrokerEnvironment.Sandbox))

  const runAbstention = async (options: { readonly cycleCreatedAtMs: number; readonly coHeld: boolean }) => {
    const draft = nativeJevCycleDraft(
      candidateJevProtocolV59Document,
      x.snapshot.manifest.calendar as Exclude<
        typeof x.snapshot.manifest.calendar,
        { readonly schedule: 'CONTINUOUS' }
      >,
      accountId,
      generationHash,
    )
    const testCycle = decodeFixtureCycle({
      ...draft,
      state: CycleState.Active,
      bindings: {},
      stateVersion: 1,
      createdAt: utcInstantFromEpochMillis(options.cycleCreatedAtMs),
      updatedAt: utcInstantFromEpochMillis(options.cycleCreatedAtMs),
    })
    const factsResult = reconciliationResultAt(
      decidedAt,
      0,
      0,
      options.coHeld ? [heldPosition({ symbol: 'MSFT', quantityAtoms: '1000000000', observedAt: decidedAt })] : [],
      [],
      Authority.Execution,
    )
    const portfolio = Result.getOrThrow(
      decodeJevPortfolio({
        purpose: JevPurpose.Entry,
        brokerState: factsResult.brokerState,
        concurrentDisjointPositions: true,
      }),
    )
    const input = {
      authorityGenerationHash: generationHash,
      cycle: testCycle,
      executionModel: candidateJevProtocolV59Document.executionModel,
      policy,
      strategy,
      reconcile: Effect.succeed(factsResult),
      decisionFinalizationHeadroomMs: 5_000,
      intradayMarketData: {
        check: Effect.void,
        loadSnapshot: () => Effect.succeed(x.snapshot),
        verifyReference: () => Effect.die('unused'),
      },
    }
    const readPrep = Result.getOrThrow(prepareObserveDecisionReads(input))
    const marketCalendar = (query: { readonly start: string; readonly end: string }) =>
      Effect.succeed({
        value: x.snapshot.manifest.calendar as Exclude<
          typeof x.snapshot.manifest.calendar,
          { readonly schedule: 'CONTINUOUS' }
        >,
        evidence: {
          requestId: 'cal',
          status: 200,
          contentHash: 'f'.repeat(64),
          observedAt: decidedAt,
          query,
        },
      })
    return Effect.runPromiseExit(
      TestClock.setTime(decidedAtMs).pipe(
        Effect.andThen(
          Effect.gen(function* () {
            const read = yield* readObserveDecisionFacts(input, readPrep, Authority.Execution)
            const binding = yield* Effect.fromResult(prepareExecutionSessionBinding(input, read.facts))
            return yield* compileObserveStrategyDecision(
              input,
              read.facts,
              binding,
              Authority.Execution,
              portfolio,
              () =>
                Effect.succeed({
                  snapshot: x.snapshot,
                  decision: {
                    schemaVersion: 'bayn.jev-entry-target.v7',
                    strategyName: 'jev',
                    sessionDate: x.draft.identity.executionSessionDate,
                    decidedAt,
                    selectedSymbols: [],
                    targetWeights: {},
                    exitPolicy: { plans: {} },
                    entryPlanRejections: {},
                    evidence: {
                      observation: { ...x.observation.payload, protocol: candidateJevProtocolV59Document },
                      batchPlan: { expiresAt: utcInstantFromEpochMillis(decidedAtMs + 10_000) },
                    } as never,
                  } as never,
                }),
            )
          }),
        ),
        Effect.provideService(BrokerRead, decisionBrokerRead(marketCalendar as never)),
        withEmptyCandidateObservations,
        provideJevTestServices,
        Effect.provide(TestClock.layer()),
        Effect.provide(Logger.layer([])),
      ),
    )
  }

  // Created at 14:32:01.500Z => unusedEntryExpiresAt = 14:33:01.500Z.
  // Next bar window due is 14:33:01.000Z + inferenceValidityMs (10s) = 14:33:11.000Z > 14:33:01.500Z.
  // Flat book must finalize instead of holding the dead lease until 14:33:01.500Z.
  const finalized = await runAbstention({
    cycleCreatedAtMs: Date.parse(session.openAt) + 2 * 60_000 + 1_500,
    coHeld: false,
  })
  if (Exit.isFailure(finalized)) throw Cause.squash(finalized.cause)
  expect(finalized.value.compiled.decision.schemaVersion).toBe('bayn.jev-entry-target.v7')
  if (finalized.value.compiled.decision.schemaVersion === 'bayn.jev-entry-target.v7') {
    expect(finalized.value.compiled.decision.selectedSymbols).toEqual([])
  }

  // Negative control A: co-held position must stay armed (NoEligibleCandidate) rather than finalizing.
  const coHeld = await runAbstention({
    cycleCreatedAtMs: Date.parse(session.openAt) + 2 * 60_000 + 1_500,
    coHeld: true,
  })
  expect(Exit.isFailure(coHeld)).toBe(true)
  if (Exit.isSuccess(coHeld)) throw new Error('Co-held Xenon abstention must remain armed')
  expect(Option.getOrThrow(Cause.findErrorOption(coHeld.cause))).toMatchObject({
    _tag: 'ObserveDecisionAwaitingSignal',
    readiness: { reason: DecisionReadinessReason.NoEligibleCandidate },
  })

  // Negative control B: lease created late enough to cover nextWindowDueMs + inferenceValidityMs stays armed.
  const coveringLease = await runAbstention({
    cycleCreatedAtMs: Date.parse(session.openAt) + 2 * 60_000 + 30_000,
    coHeld: false,
  })
  expect(Exit.isFailure(coveringLease)).toBe(true)
  if (Exit.isSuccess(coveringLease)) throw new Error('Covering Xenon lease must remain armed')
  expect(Option.getOrThrow(Cause.findErrorOption(coveringLease.cause))).toMatchObject({
    _tag: 'ObserveDecisionAwaitingSignal',
    readiness: { reason: DecisionReadinessReason.NoEligibleCandidate },
  })
})

test('unbound UnusedEntryExpired handoff retains preflight for the 1ms successor while Authority block and stale checks force re-reconciliation', async () => {
  const fixture = await executionLifecycleFixture()
  const runHandoff = async (scenario: 'expired-reuse' | 'expired-stale' | 'authority-block') => {
    const expiredCycle = decodeFixtureCycle({
      ...cycle,
      createdAt:
        scenario === 'authority-block' ? evaluatedAt : utcInstantFromEpochMillis(Date.parse(evaluatedAt) - 60_000),
      updatedAt:
        scenario === 'authority-block' ? evaluatedAt : utcInstantFromEpochMillis(Date.parse(evaluatedAt) - 60_000),
      ...(scenario === 'authority-block' ? { bindings: { snapshotId: 'a'.repeat(64) } } : {}),
    })
    let stored = expiredCycle
    let blockedCount = 0
    let reconciliations = 0
    let currencyChecks = 0
    const services = makeExactReconciliationServices(Authority.Execution)
    const executionStore: typeof services.executionStore = {
      ...services.executionStore,
      reconcile: (input, snapshot) => {
        reconciliations += 1
        return services.executionStore.reconcile(input, snapshot)
      },
    }
    const brokerRead = reconciliationProjectionFixture(
      { ...services.brokerRead, marketCalendar: calendarRead([]) },
      Effect.sync(() => {
        currencyChecks += 1
        return scenario === 'expired-reuse'
      }),
    )
    const providePass = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      effect.pipe(
        withFixtureMutationStore({ latest: () => Effect.as(Effect.void, undefined) }),
        withFixtureIntentStore(noProtection),
        withExecutionStores(executionStore),
        Effect.provideService(
          CycleStore,
          cycleStoreFixture({
            readOldestUnfinished: () => Effect.succeed(blockedCount === 0 ? Option.some(stored) : Option.none()),
            readAuthoritySlot: () => Effect.succeed(Option.some(stored)),
            readDecisionDocument: () => Effect.succeed(Option.none()),
            acquire: (draft, acquiredAt) =>
              Effect.sync(() => {
                stored = decodeFixtureCycle({
                  ...draft,
                  state: CycleState.Active,
                  bindings: {},
                  stateVersion: 1,
                  createdAt: acquiredAt,
                  updatedAt: acquiredAt,
                })
                return { cycle: stored, created: true }
              }),
            activate: (_cycleId, activatedAt) =>
              Effect.sync(() => {
                stored = decodeFixtureCycle({
                  ...stored,
                  state: CycleState.Active,
                  stateVersion: stored.stateVersion + 1,
                  updatedAt: activatedAt,
                })
                return { cycle: stored, changed: true }
              }),
            block: (_cycleId, reason, blockedAt) =>
              Effect.sync(() => {
                blockedCount += 1
                stored = decodeFixtureCycle({
                  ...stored,
                  state: CycleState.Blocked,
                  terminalReason: reason,
                  stateVersion: stored.stateVersion + 1,
                  updatedAt: blockedAt,
                  terminalAt: blockedAt,
                })
                return { cycle: stored, changed: true }
              }),
          }),
        ),
        Effect.provideService(BrokerRead, brokerRead),
        Effect.provideService(WriterFence, services.writerFence),
        withEmptyCandidateObservations,
        provideJevTestServices,
        Effect.provide(TestClock.layer()),
        Effect.provide(Logger.layer([])),
      )
    const driver = await Effect.runPromise(
      TestClock.setTime(Date.parse(evaluatedAt)).pipe(
        Effect.andThen(
          fixtureRecoveryDriver(
            fixture,
            () =>
              Effect.fail(
                new CycleDecisionBuildError({
                  failure: 'not-ready',
                  message: 'successor reached decision build',
                  readiness: {
                    reason: DecisionReadinessReason.SnapshotUnavailable,
                    message: 'successor reached decision build',
                  },
                }),
              ),
            {
              capability:
                scenario === 'authority-block'
                  ? { _tag: 'CloseOnly', executionProgram: fixture.input.executionProgram }
                  : { _tag: 'Mutation', executionProgram: fixture.input.executionProgram },
            },
          ),
        ),
        providePass,
      ),
    )
    const results = await Effect.runPromise(
      TestClock.setTime(Date.parse(evaluatedAt)).pipe(
        Effect.andThen(
          Effect.gen(function* () {
            const first = yield* driver.advance
            yield* TestClock.adjust('1 millis')
            const second = yield* driver.advance
            return { first, second }
          }),
        ),
        providePass,
      ),
    )
    if (scenario !== 'authority-block') {
      expect(unusedEntryExpiresAt(expiredCycle)).toBeLessThanOrEqual(Date.parse(evaluatedAt))
    }
    return { ...results, reconciliations, currencyChecks }
  }

  const reused = await runHandoff('expired-reuse')
  expect(reused.first.result).toMatchObject({
    outcome: 'RECOVERED',
    action: 'BLOCKED',
    cycle: { terminalReason: CycleTerminalReason.UnusedEntryExpired },
  })
  expect(reused.currencyChecks).toBeGreaterThanOrEqual(1)
  expect(reused.reconciliations).toBe(1)

  const stale = await runHandoff('expired-stale')
  expect(stale.first.result).toMatchObject({
    outcome: 'RECOVERED',
    action: 'BLOCKED',
    cycle: { terminalReason: CycleTerminalReason.UnusedEntryExpired },
  })
  expect(stale.reconciliations).toBe(2)

  const authority = await runHandoff('authority-block')
  expect(authority.first.result).toMatchObject({
    outcome: 'RECOVERED',
    action: 'BLOCKED',
    cycle: { terminalReason: CycleTerminalReason.Authority },
  })
  expect(authority.currencyChecks).toBe(0)
  expect(authority.reconciliations).toBe(1)
})

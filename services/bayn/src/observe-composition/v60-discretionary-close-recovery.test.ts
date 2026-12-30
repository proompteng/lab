import { describe, expect, test } from 'bun:test'
import { Clock, Effect, Option, Result, Schema } from 'effect'
import { TestClock } from 'effect/testing'

import { atTestTime } from '../effect-test-support'
import { orderRequestBody } from '../broker/alpaca-mutations/decisions'
import { MutationOperation } from '../broker/alpaca-mutations/model'
import { BrokerRead, type BrokerReadShape } from '../broker/alpaca/model'
import { AutonomousCycleSchema, CycleState, CycleTerminalReason } from '../cycle/model'
import {
  makeExecutionCycleClosure,
  type ExecutionCycleClosure,
  type ExecutionCycleClosureStoreShape,
} from '../db/execution-cycle-closure'
import { DecisionConstruction } from '../decision-construction'
import {
  Authority,
  DiscrepancyKind,
  IntentState,
  KillState,
  OrderSide,
  OrderStatus,
  OrderType,
  ReconciliationStatus,
  TerminalOutcome,
  TimeInForce,
  type Order,
} from '../execution/contracts'
import { planExecutionIntent, type StoredIntent } from '../execution/intents/domain'
import { legacyCycleClosureSchemaVersion } from '../execution/legacy-wire'
import { MutationEventType, type MutationEvent } from '../execution/mutations/model'
import { strategyExecutionRiskPolicy } from '../execution/risk-policy'
import { canonicalHashV1Result } from '../hash'
import { JevBatchStore } from '../jev/batch-evaluation'
import { JevClient } from '../jev/client'
import { entryInferenceFixtureLayer, entryProviderFixture } from '../jev/entry-inference.test-support'
import { JevEvaluationStore } from '../jev/evaluation'
import { decideJevExit, JevExitReason } from '../jev/exit'
import { nativeJevBatchResult, nativeJevFixture } from '../jev/native.test-support'
import { JevPositionStore, JevPurpose } from '../jev/portfolio'
import { jevPricingQuery } from '../jev/runtime'
import { IntradaySnapshotPurpose, type IntradayMarketDataService } from '../market-data/intraday/model'
import { persistIntradayRecordRows } from '../market-data/intraday/verification'
import type { ReconciliationPassResult } from '../reconciler'
import { reconciledStateHash } from '../reconciliation/broker-model'
import { strictParseOptions } from '../schemas'
import { constructExecutionDecision, constructObserveShadowDecision } from '../shadow-decision'
import { longEntryBrokerReads } from '../testing/entry-broker-reads.test-support'
import {
  noProtection,
  withFixtureIntentStore,
  withFixtureMutationStore,
} from '../testing/execution-stores.test-support'
import { makeJevMarketTestSnapshot as makeIntradayMomentumTestSnapshot } from '../testing/jev-market-fixture'
import { fixtureRuntime } from '../testing/runtime-fixtures'
import { fixtureStreamingReference, streamingFixtureFromRaw } from '../testing/streaming-market-fixture'
import { CandidateObservationStore } from './candidate-observation'
import { effectiveWaitingDeadlineAt } from './cycle-scheduler-machines'
import { buildMutationShadowCycleDecision, prepareClosingExecutionCycleDecision } from './decision-builder'
import { ensureExecutionCycleClosure } from './execution-cycle'
import {
  decidePreparedMutationIntent,
  documentWorkingCloseCancelDueAt,
  workingCloseOrderCancelDueAt,
  workingDiscretionaryCloseOrderMaxAgeMs,
} from './mutation-decisions'
import { prepareMutationIntent } from './mutation-intent-interpreter'
import { sandboxExecutionProgram } from './observe-composition-harness.test-support'
import { advancePositionProtection } from './position-protection-interpreter'
import { executionAdvanceDeadline, ExecutionDeadlineReason } from './recovery-driver'
import { prepareObserveStartup } from './startup'
import { resumeResidualClose } from './stop-residual'

const decodeFixtureCycle = Schema.decodeUnknownSync(AutonomousCycleSchema, strictParseOptions)
const generationHash = 'b'.repeat(64)

const runWithConstruction = <A, E>(program: Effect.Effect<A, E, DecisionConstruction>) =>
  Effect.runPromise(
    program.pipe(
      Effect.provideService(DecisionConstruction, {
        observe: constructObserveShadowDecision,
        execution: constructExecutionDecision,
      }),
    ),
  )

const withBrokerCut = (
  facts: ReconciliationPassResult,
  state: ReconciliationPassResult['brokerState'],
  overrides: Partial<ReconciliationPassResult['report']['reconciliation']> = {},
): ReconciliationPassResult => {
  const hash = Result.getOrThrow(reconciledStateHash(state))
  const reconciliation = { ...state.reconciliation, expectedHash: hash, observedHash: hash, ...overrides }
  return { ...facts, brokerState: { ...state, reconciliation }, report: { ...facts.report, reconciliation } }
}

const activeNativeFixture = (purpose: JevPurpose = JevPurpose.Entry, shortFavored = false) =>
  nativeJevFixture(
    purpose,
    undefined,
    'jev-native-test',
    fixtureRuntime.definition.parameters,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    shortFavored,
  )

const buildClosingFixture = async (opts?: { readonly short?: boolean; readonly forceFlatTarget?: boolean }) => {
  const short = opts?.short === true
  const forceFlatTarget = opts?.forceFlatTarget === true
  const native = activeNativeFixture(JevPurpose.Entry, short)
  const managed = activeNativeFixture(JevPurpose.Manage, short).portfolio
  const accountId = native.portfolio.brokerState.account.accountId
  const at = native.query.observedAt

  const factsAt = (observedAt: string, held = false): ReconciliationPassResult => {
    const source = held ? managed.brokerState : native.portfolio.brokerState
    const state = {
      ...source,
      account: { ...source.account, observedAt },
      positions: source.positions.map((position) => ({ ...position, observedAt })),
      positionsObservedAt: observedAt,
      orders: source.orders.map((order) => ({ ...order, observedAt })),
      ordersObservedAt: observedAt,
    }
    const hash = Result.getOrThrow(reconciledStateHash(state))
    const reconciliation = {
      ...source.reconciliation,
      reconciledAt: observedAt,
      expectedHash: hash,
      observedHash: hash,
    }
    return {
      report: {
        reconciliation,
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
      brokerState: { ...state, reconciliation },
      riskContext: {
        tradingDate: native.query.sessionDate,
        authority: {
          schemaVersion: 'bayn.paper-authority.v1',
          generationHash,
          maximum: Authority.Execution,
          effective: Authority.Execution,
          kill: KillState.Clear,
          version: 1,
          updatedAt: observedAt,
        },
        authorityObservedAt: observedAt,
        unknownMutationCount: 0,
        dailyTradedNotionalMicros: '0',
        dayStartEquityMicros: state.account.equityMicros,
        peakEquityMicros: state.account.equityMicros,
      },
    }
  }

  const snapshotAt = (query: Parameters<IntradayMarketDataService['loadSnapshot']>[0], bid: number) => {
    const raw = makeIntradayMomentumTestSnapshot(
      native.protocol,
      { ...query, archiveWatermarks: [] },
      { AAPL: 0.02 },
      10,
    )
    return streamingFixtureFromRaw(
      {
        ...raw,
        quotes: raw.quotes.map((quote) =>
          quote.symbol === 'AAPL' ? { ...quote, bidPrice: bid, askPrice: bid + 0.01 } : quote,
        ),
      },
      query,
    ).snapshot
  }

  const freshMarket: IntradayMarketDataService = {
    check: Effect.void,
    loadSnapshot: (query) =>
      Effect.sync(
        () =>
          streamingFixtureFromRaw(
            makeIntradayMomentumTestSnapshot(native.protocol, { ...query, archiveWatermarks: [] }, { AAPL: 0.02 }, 10),
            query,
          ).snapshot,
      ),
    verifyReference: fixtureStreamingReference,
  }
  const marketWith = (loadSnapshot: IntradayMarketDataService['loadSnapshot']): IntradayMarketDataService => ({
    ...freshMarket,
    loadSnapshot,
  })

  const selectedCycle = decodeFixtureCycle({
    ...native.draft,
    state: CycleState.Active,
    bindings: {},
    stateVersion: 1,
    createdAt: at,
    updatedAt: at,
  })
  const input = {
    accountId,
    authorityGenerationHash: generationHash,
    pollIntervalMs: 30_000,
    reconciliationIntervalMs: 30_000,
    reconciliationPassTimeoutMs: 30_000,
    strategy: fixtureRuntime,
    intradayMarketData: freshMarket,
  }
  const preparation = Result.getOrThrow(prepareObserveStartup(input))
  const policy = await runWithConstruction(Effect.fromResult(strategyExecutionRiskPolicy(accountId, fixtureRuntime)))
  const unused = Effect.die(new Error('Unexpected fixture I/O'))
  const broker: BrokerReadShape = {
    ...longEntryBrokerReads(native.portfolio.brokerState.account, at),
    positions: unused,
    orders: () => unused,
    orderById: () => unused,
    orderByClientId: () => unused,
    feeActivities: () => unused,
    fillActivities: () => unused,
    marketCalendar: () =>
      Effect.succeed({
        value: native.query.calendar,
        evidence: {
          requestId: 'fixture',
          status: 200,
          contentHash: 'f'.repeat(64),
          observedAt: at,
        },
      }),
  }
  const entryDocument = await runWithConstruction(
    atTestTime(Date.parse(at), () =>
      buildMutationShadowCycleDecision({
        authorityGenerationHash: generationHash,
        cycle: selectedCycle,
        executionModel: preparation.executionModel,
        policy,
        reconcile: Effect.succeed(factsAt(at)),
        strategy: fixtureRuntime,
        intradayMarketData: freshMarket,
      }),
    ).pipe(
      Effect.provideService(BrokerRead, broker),
      Effect.provideService(CandidateObservationStore, {
        record: () => Effect.void,
        latestJevWindowEnd: () => Effect.succeed(Option.none()),
      }),
      Effect.provideService(JevBatchStore, {
        read: () => unused,
        pending: () => Effect.succeed([]),
        begin: ({ plan }) =>
          Clock.currentTimeMillis.pipe(
            Effect.map((now) => ({
              plan,
              dispatches: [],
              result: nativeJevBatchResult(plan, new Date(now).toISOString(), (symbol) => symbol === 'AAPL'),
            })),
          ),
        complete: () => unused,
        finish: () => unused,
      }),
      Effect.provideService(JevEvaluationStore, {
        read: () => unused,
        recordAll: () => unused,
        abandon: () => unused,
      }),
      Effect.provide(entryInferenceFixtureLayer),
      Effect.provideService(JevClient, entryProviderFixture({ evaluate: () => unused })),
      Effect.provideService(JevPositionStore, { read: () => unused }),
      Effect.provide(TestClock.layer()),
    ),
  )
  const cycle = decodeFixtureCycle({
    ...selectedCycle,
    bindings: { snapshotId: entryDocument.bindings.snapshotId, decisionHash: entryDocument.contentHash },
    stateVersion: 2,
    updatedAt: entryDocument.createdAt,
  })
  const entry = entryDocument.strategyDecision
  if (entry?.schemaVersion !== 'bayn.jev-entry-target.v7') throw new Error('Expected a Jev entry')
  const plan = entry.exitPolicy.plans['AAPL']
  if (plan === undefined) throw new Error('Expected an AAPL exit plan')
  const quantity = BigInt(plan.maximumQuantityAtoms)
  const priceAtoms =
    plan.levels.schemaVersion === 'bayn.jev-strategy-exit-plan.v4'
      ? BigInt(plan.levels.maximumEntryPriceMicros) * 1000n
      : BigInt(plan.levels.minimumEntryPriceMicros) * 1000n
  const stopBid = Number(plan.levels.stopPriceMicros) / 1_000_000
  const signedQuantity = short ? -quantity : quantity
  const cost = (signedQuantity * priceAtoms) / 1_000_000_000_000n

  const makeHeldFacts = (observedAt: string, currentQuantity = quantity) => {
    const originalFacts = factsAt(observedAt, true)
    const signedCurrent = short ? -currentQuantity : currentQuantity
    const currentCost = (signedCurrent * priceAtoms) / 1_000_000_000_000n
    const state = {
      ...originalFacts.brokerState,
      orders: originalFacts.brokerState.orders.map((order) => ({
        ...order,
        side: short ? OrderSide.Sell : OrderSide.Buy,
        quantityAtoms: String(quantity + 1n),
        filledQuantityAtoms: String(quantity),
      })),
      positions:
        currentQuantity === 0n
          ? []
          : originalFacts.brokerState.positions.map((position) => ({
              ...position,
              quantityAtoms: String(signedCurrent),
              costBasisMicros: String(currentCost),
            })),
    }
    return withBrokerCut(originalFacts, state)
  }

  const exitAt = new Date(Date.parse(at) + 60_000).toISOString()
  const portfolio = structuredClone(managed)
  if (portfolio.purpose !== JevPurpose.Manage) throw new Error('Expected managed portfolio')
  const fill = portfolio.entryFills[0]
  if (fill === undefined) throw new Error('Expected entry fill')
  const query = Result.getOrThrow(
    jevPricingQuery(
      cycle,
      native.protocol,
      native.query.calendar,
      exitAt,
      ['AAPL'],
      IntradaySnapshotPurpose.Liquidation,
    ),
  )
  const trigger = snapshotAt(query, stopBid)
  // For short closes we exercise the forceLiquidate flat-target close path (bayn.execution-flat-target.v1, BUY DAY Limit).
  const exitTarget =
    short || forceFlatTarget
      ? undefined
      : Result.getOrThrow(
          decideJevExit({
            cycleId: cycle.identity.cycleId,
            sessionDate: cycle.identity.executionSessionDate,
            protocol: native.protocol,
            portfolio: {
              ...portfolio,
              entryDecisionHash: entryDocument.contentHash,
              exitPolicy: entry.exitPolicy,
              entryFills: [
                {
                  ...fill,
                  side: OrderSide.Buy,
                  quantityAtoms: String(quantity),
                  priceAtoms: String(priceAtoms),
                  occurredAt: at,
                },
              ],
              brokerState: makeHeldFacts(exitAt).brokerState,
            },
            observedAt: exitAt,
            trigger: {
              reason: JevExitReason.ProtectiveStop,
              manifest: trigger.manifest,
              rows: Result.getOrThrow(persistIntradayRecordRows(trigger)),
            },
          }),
        )

  const closeResult = await runWithConstruction(
    atTestTime(Date.parse(exitAt), () =>
      prepareClosingExecutionCycleDecision({
        input: {
          ...input,
          intradayMarketData: marketWith((pricing) => Effect.succeed(snapshotAt(pricing, stopBid))),
        },
        preparation,
        policy,
        cycle,
        entryDocument,
        ...(exitTarget === undefined ? {} : { exitTarget }),
        closeExpiresAt: selectedCycle.window.executionCloseAt,
        reconcile: Effect.succeed(makeHeldFacts(exitAt)),
      }),
    ).pipe(Effect.provide(entryInferenceFixtureLayer), Effect.provide(TestClock.layer())),
  )
  const risk = closeResult.document.deltaRisk[0]
  const target = closeResult.document.targetPlan.intentTargets[0]
  if (risk === undefined || target === undefined) throw new Error('Expected close intent')
  const authority = makeHeldFacts(exitAt).riskContext.authority
  if (authority === null) throw new Error('Expected authority')
  const closeIntent = await runWithConstruction(
    planExecutionIntent(
      {
        schemaVersion: 'bayn.intent-plan.v3',
        ...target,
        limitPriceMicros: risk.limitPriceMicros,
        notionalLimitMicros: risk.notionalLimitMicros,
        createdAt: closeResult.document.createdAt,
      },
      { authority },
    ),
  )
  const accepted: MutationEvent = {
    schemaVersion: 'bayn.paper-mutation-event.v1',
    eventId: '1'.repeat(64),
    mutationId: '2'.repeat(64),
    intentId: closeIntent.intentId,
    sequence: 2,
    operation: MutationOperation.Submit,
    eventType: MutationEventType.SubmitAccepted,
    requestHash: Result.getOrThrow(canonicalHashV1Result(Result.getOrThrow(orderRequestBody(closeIntent)))),
    consistencyDelayMs: 1_000,
    brokerOrderId: 'stale-discretionary-close',
    occurredAt: exitAt,
  }
  const open = Result.getOrThrow(decidePreparedMutationIntent(closeIntent, accepted))
  if (open._tag !== 'Pending') throw new Error('Expected pending discretionary close')

  return {
    native,
    input,
    preparation,
    policy,
    cycle,
    entryDocument,
    closeDocument: closeResult.document,
    closeIntent,
    risk,
    target,
    authority,
    accepted,
    openOrder: open.order,
    quantity,
    signedQuantity,
    cost,
    priceAtoms,
    stopBid,
    at,
    exitAt,
    snapshotAt,
    marketWith,
    factsAt,
    makeHeldFacts,
    closeWindow: {
      startAt: selectedCycle.window.executionCloseAt,
      submitCutoffAt: closeResult.document.submissionCutoffAt,
      expiresAt: closeResult.document.expiresAt,
    },
  }
}

describe('V60 discretionary close recovery after protection release', () => {
  test.each([
    { label: 'long unfilled', short: false, filledRatio: 0n },
    { label: 'long partial 40%', short: false, filledRatio: 40n },
  ] as const)(
    '$label discretionary close cancels after 10s staleness boundary (not 300s) and respects allowSubmit=false',
    async ({ short, filledRatio }) => {
      const fx = await buildClosingFixture({ short })
      const filled = (fx.quantity * filledRatio) / 100n
      const remaining = fx.quantity - filled
      const record: StoredIntent = {
        intent: {
          ...fx.closeIntent,
          state: IntentState.Acknowledged,
          riskDecisionId: fx.risk.evaluation.decision.decisionId,
        },
        decision: fx.risk.evaluation.decision,
        stateVersion: 3,
        updatedAt: fx.exitAt,
      }

      const check = async (offsetMs: number, allowSubmit: boolean) => {
        const checkAt = new Date(Date.parse(fx.exitAt) + offsetMs).toISOString()
        const base = fx.makeHeldFacts(checkAt, remaining)
        const reconciliation = withBrokerCut(base, {
          ...base.brokerState,
          orders: [
            ...base.brokerState.orders,
            {
              ...fx.openOrder,
              status: filled === 0n ? OrderStatus.New : OrderStatus.PartiallyFilled,
              filledQuantityAtoms: String(filled),
              observedAt: checkAt,
            },
          ],
        })
        return runWithConstruction(
          prepareMutationIntent(
            {
              ...fx.input,
              mutationPhase: 'CLOSE',
              executionCycleCloseSubmitCutoffAt: fx.closeDocument.submissionCutoffAt,
              executionCycleCloseExpiresAt: fx.closeDocument.expiresAt,
            },
            fx.preparation,
            fx.policy,
            fx.cycle,
            fx.closeDocument,
            Effect.succeed(reconciliation),
            allowSubmit,
            false,
            {
              now: Effect.succeed(checkAt),
              restrictAuthority: () => Effect.die(new Error('Unexpected authority restriction')),
              readFacts: () =>
                Effect.succeed({
                  snapshot: {
                    contentHash: fx.closeDocument.bindings.snapshotContentHash,
                    finalizedAt: fx.closeDocument.bindings.snapshotFinalizedAt,
                  },
                  reconciliation,
                  authority: { ...fx.authority, updatedAt: checkAt },
                  evaluatedAt: checkAt,
                }),
            },
          ).pipe(
            withFixtureIntentStore({
              ...noProtection,
              read: () => Effect.succeed(Option.some(record)),
              commitClosing: () => Effect.die(new Error('Unexpected close commit')),
            }),
            withFixtureMutationStore({
              latest: (_id, op) => Effect.succeed(op === MutationOperation.Submit ? fx.accepted : undefined),
            }),
          ),
        )
      }

      // Just before 10s: still resting.
      expect(await check(9_999, true)).toEqual({
        _tag: 'Wait',
        observedAt: new Date(Date.parse(fx.exitAt) + 9_999).toISOString(),
        waitReason: 'intent-nonterminal',
      })
      // At 10s with allowSubmit=false (RecoveryOnly): never cancels.
      expect(await check(10_000, false)).toEqual({
        _tag: 'Wait',
        observedAt: new Date(Date.parse(fx.exitAt) + 10_000).toISOString(),
        waitReason: 'intent-nonterminal',
      })
      // At 10s with allowSubmit=true: MUST cancel immediately instead of waiting 300s!
      expect(await check(10_000, true)).toEqual({
        _tag: 'Execute',
        action: 'CANCEL',
        intentId: fx.closeIntent.intentId,
        observedAt: new Date(Date.parse(fx.exitAt) + 10_000).toISOString(),
      })
    },
  )

  test('simultaneous fill with unresolved close mutation hands off to ClosureReplanning instead of deadlocking', async () => {
    const fx = await buildClosingFixture()
    const checkAt = new Date(Date.parse(fx.exitAt) + 2_000).toISOString()
    const base = fx.makeHeldFacts(checkAt, 0n)
    const filledCloseOrder: Order = {
      ...fx.openOrder,
      status: OrderStatus.Filled,
      filledQuantityAtoms: String(fx.quantity),
      observedAt: checkAt,
    }
    const discrepancyState = {
      ...base.brokerState,
      orders: [...base.brokerState.orders, filledCloseOrder],
    }
    const hash = Result.getOrThrow(reconciledStateHash(discrepancyState))
    const discrepancyRecon: ReconciliationPassResult = {
      ...base,
      brokerState: {
        ...discrepancyState,
        reconciliation: {
          ...discrepancyState.reconciliation,
          status: ReconciliationStatus.Discrepancy,
          expectedHash: '4'.repeat(64),
          observedHash: hash,
          discrepancies: [
            {
              discrepancyId: '5'.repeat(64),
              kind: DiscrepancyKind.Mutation,
              identity: fx.closeIntent.intentId,
              expected: 'settled',
              observed: 'unknown',
              evidenceHash: '7'.repeat(64),
              firstObservedAt: checkAt,
              lastObservedAt: checkAt,
            },
          ],
        },
      },
      report: {
        ...base.report,
        reconciliation: {
          ...discrepancyState.reconciliation,
          status: ReconciliationStatus.Discrepancy,
          expectedHash: '4'.repeat(64),
          observedHash: hash,
        },
        metrics: { ...base.report.metrics, accountingExact: false, discrepancyCount: 1 },
      },
      riskContext: { ...base.riskContext, unknownMutationCount: 1 },
    }
    const closure = Result.getOrThrow(
      makeExecutionCycleClosure({
        schemaVersion: legacyCycleClosureSchemaVersion,
        cycleId: fx.cycle.identity.cycleId,
        entryDecisionHash: fx.entryDocument.contentHash,
        document: fx.closeDocument,
        createdAt: fx.closeDocument.createdAt,
        expiresAt: fx.closeDocument.expiresAt,
      }),
    )

    const outcome = await Effect.runPromise(
      atTestTime(Date.parse(checkAt), () =>
        advancePositionProtection({
          input: fx.input,
          cycle: fx.cycle,
          document: fx.entryDocument,
          protocol: fx.native.protocol,
          policy: fx.policy,
          reconciliation: discrepancyRecon,
          capability: { _tag: 'Mutation', executionProgram: sandboxExecutionProgram() },
          closeDue: true,
          closeExpiresAt: fx.closeDocument.expiresAt,
          committedClosure: Effect.succeed(closure),
        }),
      ).pipe(
        Effect.provide(TestClock.layer()),
        withFixtureIntentStore({
          ...noProtection,
          read: () => Effect.succeed(Option.none()),
        }),
        withFixtureMutationStore({
          latest: () => Effect.succeed<MutationEvent | undefined>(undefined),
        }),
        Effect.provideService(JevPositionStore, {
          read: () => Effect.die(new Error('Unexpected JevPositionStore read')),
        }),
      ),
    )

    expect(outcome).toEqual({ _tag: 'Ready' })
  })

  test('expired unsubmitted close plan before submitCutoffAt replans instead of returning the expired document', async () => {
    const fx = await buildClosingFixture()
    const expiredAt = new Date(Date.parse(fx.risk.evaluation.decision.expiresAt) + 1_000).toISOString()
    expect(Date.parse(expiredAt)).toBeLessThan(Date.parse(fx.closeDocument.submissionCutoffAt))

    const closure = Result.getOrThrow(
      makeExecutionCycleClosure({
        schemaVersion: legacyCycleClosureSchemaVersion,
        cycleId: fx.cycle.identity.cycleId,
        entryDecisionHash: fx.entryDocument.contentHash,
        document: fx.closeDocument,
        createdAt: fx.closeDocument.createdAt,
        expiresAt: fx.closeDocument.expiresAt,
      }),
    )
    const approvedRecord: StoredIntent = {
      intent: {
        ...fx.closeIntent,
        state: IntentState.Approved,
        riskDecisionId: fx.risk.evaluation.decision.decisionId,
      },
      decision: fx.risk.evaluation.decision,
      stateVersion: 1,
      updatedAt: fx.exitAt,
    }
    let replans = 0
    const closureStore: ExecutionCycleClosureStoreShape = {
      read: () => Effect.succeed(Option.some(closure)),
      readLatestReplan: () => Effect.succeed(Option.none()),
      bind: () => Effect.die(new Error('Unexpected bind')),
      bindReplan: (value) =>
        Effect.sync(() => {
          replans += 1
          return value
        }),
      containsIntent: () => Effect.succeed(true),
    }
    const recon = fx.makeHeldFacts(expiredAt, fx.quantity)
    const result = await runWithConstruction(
      atTestTime(Date.parse(expiredAt), () =>
        ensureExecutionCycleClosure({
          input: {
            ...fx.input,
            executionCycleClosureStore: closureStore,
            intradayMarketData: fx.marketWith((pricing) => Effect.succeed(fx.snapshotAt(pricing, fx.stopBid))),
          },
          preparation: fx.preparation,
          policy: fx.policy,
          cycle: fx.cycle,
          entryDocument: fx.entryDocument,
          closeWindow: {
            startAt: fx.closeWindow.startAt,
            submitCutoffAt: fx.closeDocument.submissionCutoffAt,
            expiresAt: fx.closeDocument.expiresAt,
          },
          existing: closure,
          reconcile: Effect.succeed(recon),
          refreshReconciliation: Effect.succeed(recon),
        }),
      ).pipe(
        Effect.provide(entryInferenceFixtureLayer),
        Effect.provide(TestClock.layer()),
        withFixtureIntentStore({
          ...noProtection,
          read: () => Effect.succeed(Option.some(approvedRecord)),
          commitClosing: () => Effect.die(new Error('Unexpected close commit')),
        }),
        withFixtureMutationStore({
          latest: () => Effect.succeed<MutationEvent | undefined>(undefined),
        }),
      ),
    )

    expect(replans).toBe(1)
    expect(result._tag).toBe('Close')
    if (result._tag !== 'Close') throw new Error('Expected replanned close')
    expect(result.document.replanGenerationHash).toBe(closure.contentHash)
    expect(result.document.orderedIntentIds).not.toEqual(fx.closeDocument.orderedIntentIds)
  })

  test('intent-nonterminal deadline and scheduler wake honor closeCancelDueAt (10s instead of 30s)', async () => {
    const fx = await buildClosingFixture()
    const cancelDueAt = new Date(Date.parse(fx.exitAt) + 10_000).toISOString()
    const waitingResult = {
      outcome: 'RECOVERED' as const,
      action: 'WAITING' as const,
      observedAt: fx.exitAt,
      cycle: fx.cycle,
      waitReason: 'intent-nonterminal' as const,
      closeCancelDueAt: cancelDueAt,
    }

    const deadline = executionAdvanceDeadline(
      {
        observation: { result: 'SUCCESS', outcome: 'WAITING', waitReason: 'intent-nonterminal', observedAt: fx.exitAt },
        result: waitingResult,
      },
      fx.exitAt,
      { recoveryDelayMs: 30_000, financialFreshnessMs: 30_000, sessionCloseStartLeadMs: 5 * 60_000 },
    )
    expect(deadline).toEqual({
      at: cancelDueAt,
      reason: ExecutionDeadlineReason.Close,
    })
    expect(effectiveWaitingDeadlineAt(waitingResult)).toBe(cancelDueAt)
  })

  test('resumeResidualClose cancels stale non-profit residual order at 10s even when exits.length > 1', async () => {
    const fx = await buildClosingFixture()
    const staleAt = new Date(Date.parse(fx.exitAt) + 10_000).toISOString()
    const firstFill = (fx.quantity * 30n) / 100n
    const secondFill = (fx.quantity * 20n) / 100n
    const remaining = fx.quantity - firstFill - secondFill
    const entryCreatedAt = fx.entryDocument.createdAt
    const stopPriceMicros = String(Math.round(fx.stopBid * 1_000_000))
    const p1: StoredIntent = {
      intent: {
        ...fx.closeIntent,
        intentId: 'd'.repeat(64),
        clientOrderId: 'b1_' + 'D'.repeat(43),
        side: OrderSide.Sell,
        orderType: OrderType.StopLimit,
        quantityAtoms: String(fx.quantity),
        protection: {
          _tag: 'StopLimit',
          stopPriceMicros,
          entryDecisionHash: fx.entryDocument.contentHash,
        },
        state: IntentState.Terminal,
        terminalOutcome: TerminalOutcome.Canceled,
        createdAt: entryCreatedAt,
      },
      decision: fx.risk.evaluation.decision,
      stateVersion: 4,
      updatedAt: fx.exitAt,
    }
    const p2: StoredIntent = {
      intent: {
        ...p1.intent,
        intentId: 'e'.repeat(64),
        clientOrderId: 'b1_' + 'E'.repeat(43),
        quantityAtoms: String(fx.quantity - firstFill),
        createdAt: new Date(Date.parse(entryCreatedAt) + 1_000).toISOString(),
      },
      decision: fx.risk.evaluation.decision,
      stateVersion: 4,
      updatedAt: fx.exitAt,
    }
    const exit1: Order = {
      schemaVersion: 'bayn.order.v3',
      accountId: fx.input.accountId,
      brokerOrderId: 'exit-stop-1',
      clientOrderId: p1.intent.clientOrderId,
      intentId: p1.intent.intentId,
      symbol: 'AAPL',
      side: OrderSide.Sell,
      orderType: OrderType.StopLimit,
      timeInForce: TimeInForce.Day,
      quantityAtoms: p1.intent.quantityAtoms,
      filledQuantityAtoms: String(firstFill),
      stopPriceMicros,
      limitPriceMicros: p1.intent.limitPriceMicros,
      status: OrderStatus.Canceled,
      observedAt: fx.exitAt,
    }
    const exit2: Order = {
      ...exit1,
      brokerOrderId: 'exit-stop-2',
      clientOrderId: p2.intent.clientOrderId,
      intentId: p2.intent.intentId,
      quantityAtoms: p2.intent.quantityAtoms,
      filledQuantityAtoms: String(secondFill),
    }
    const basePlanFacts = fx.makeHeldFacts(fx.exitAt, remaining)
    const planFacts = withBrokerCut(basePlanFacts, {
      ...basePlanFacts.brokerState,
      orders: [...basePlanFacts.brokerState.orders, exit1, exit2],
    })
    const replanClose = await runWithConstruction(
      atTestTime(Date.parse(fx.exitAt), () =>
        prepareClosingExecutionCycleDecision({
          input: {
            ...fx.input,
            intradayMarketData: fx.marketWith((pricing) => Effect.succeed(fx.snapshotAt(pricing, fx.stopBid))),
          },
          preparation: fx.preparation,
          policy: fx.policy,
          cycle: fx.cycle,
          entryDocument: fx.entryDocument,
          replanGenerationHash: 'c'.repeat(64),
          closeExpiresAt: fx.closeWindow.expiresAt,
          reconcile: Effect.succeed(planFacts),
        }),
      ).pipe(Effect.provide(entryInferenceFixtureLayer), Effect.provide(TestClock.layer())),
    )
    const rRisk = replanClose.document.deltaRisk[0]
    const rTarget = replanClose.document.targetPlan.intentTargets[0]
    if (rRisk === undefined || rTarget === undefined) throw new Error('Expected replan target')
    const rIntent = await runWithConstruction(
      planExecutionIntent(
        {
          schemaVersion: 'bayn.intent-plan.v3',
          ...rTarget,
          limitPriceMicros: rRisk.limitPriceMicros,
          notionalLimitMicros: rRisk.notionalLimitMicros,
          ...(replanClose.document.replanGenerationHash === undefined
            ? {}
            : { replanGenerationHash: replanClose.document.replanGenerationHash }),
          createdAt: replanClose.document.createdAt,
        },
        { authority: fx.authority },
      ),
    )
    const closure: ExecutionCycleClosure = Result.getOrThrow(
      makeExecutionCycleClosure({
        schemaVersion: legacyCycleClosureSchemaVersion,
        cycleId: fx.cycle.identity.cycleId,
        entryDecisionHash: fx.entryDocument.contentHash,
        document: replanClose.document,
        createdAt: replanClose.document.createdAt,
        expiresAt: replanClose.document.expiresAt,
      }),
    )
    const rAccepted: MutationEvent = {
      ...fx.accepted,
      intentId: rIntent.intentId,
      requestHash: Result.getOrThrow(canonicalHashV1Result(Result.getOrThrow(orderRequestBody(rIntent)))),
      brokerOrderId: '47a07e77-fbba-4906-a55f-a977bc04de8d',
      occurredAt: fx.exitAt,
    }
    const rOpen = Result.getOrThrow(decidePreparedMutationIntent(rIntent, rAccepted))
    if (rOpen._tag !== 'Pending') throw new Error('Expected pending replan order')
    const base = fx.makeHeldFacts(staleAt, remaining)
    const facts = withBrokerCut(base, {
      ...base.brokerState,
      orders: [
        ...base.brokerState.orders,
        { ...exit1, observedAt: staleAt },
        { ...exit2, observedAt: staleAt },
        {
          ...rOpen.order,
          status: OrderStatus.New,
          filledQuantityAtoms: '0',
          observedAt: staleAt,
        },
      ],
    })
    const step = await Effect.runPromise(
      resumeResidualClose({
        input: { ...fx.input, mutationPhase: 'CLOSE' },
        cycle: fx.cycle,
        closure,
        exits: [
          { ...exit1, observedAt: staleAt },
          { ...exit2, observedAt: staleAt },
        ],
        protective: [p1, p2],
        facts,
        inventory: remaining,
        observedAt: staleAt,
        maxAgeMs: fx.policy.maxBrokerStateAgeMs,
        canCancel: true,
      }).pipe(
        withFixtureIntentStore({
          ...noProtection,
          read: (id) =>
            Effect.succeed(
              id === rIntent.intentId
                ? Option.some({
                    intent: {
                      ...rIntent,
                      state: IntentState.Acknowledged,
                      riskDecisionId: rRisk.evaluation.decision.decisionId,
                    },
                    decision: rRisk.evaluation.decision,
                    stateVersion: 3,
                    updatedAt: fx.exitAt,
                  })
                : Option.none(),
            ),
        }),
        withFixtureMutationStore({
          latest: (id, op) =>
            Effect.succeed(id === rIntent.intentId && op === MutationOperation.Submit ? rAccepted : undefined),
        }),
      ),
    )

    expect(step).toEqual({
      _tag: 'Execute',
      observedAt: staleAt,
      intentId: rIntent.intentId,
      action: 'CANCEL',
    })
  })

  test('forceLiquidate flat-target committed closure stays sticky before closeWindow.startAt instead of returning AWAITING_CLOSE_WINDOW', async () => {
    const fx = await buildClosingFixture({ short: false, forceFlatTarget: true })
    expect(fx.closeDocument.strategyDecision?.schemaVersion).toBe('bayn.execution-flat-target.v1')
    const checkAt = new Date(Date.parse(fx.exitAt) + 1_000).toISOString()
    expect(checkAt < fx.closeWindow.startAt).toBe(true)

    const closure = Result.getOrThrow(
      makeExecutionCycleClosure({
        schemaVersion: legacyCycleClosureSchemaVersion,
        cycleId: fx.cycle.identity.cycleId,
        entryDecisionHash: fx.entryDocument.contentHash,
        document: fx.closeDocument,
        createdAt: fx.closeDocument.createdAt,
        expiresAt: fx.closeDocument.expiresAt,
      }),
    )
    const activeRecord: StoredIntent = {
      intent: {
        ...fx.closeIntent,
        state: IntentState.Acknowledged,
        riskDecisionId: fx.risk.evaluation.decision.decisionId,
      },
      decision: fx.risk.evaluation.decision,
      stateVersion: 3,
      updatedAt: fx.exitAt,
    }
    const closureStore: ExecutionCycleClosureStoreShape = {
      read: () => Effect.succeed(Option.some(closure)),
      readLatestReplan: () => Effect.succeed(Option.none()),
      bind: () => Effect.die(new Error('Unexpected bind')),
      bindReplan: () => Effect.die(new Error('Unexpected replan')),
      containsIntent: () => Effect.succeed(true),
    }
    const recon = fx.makeHeldFacts(checkAt, fx.quantity)
    const result = await runWithConstruction(
      atTestTime(Date.parse(checkAt), () =>
        ensureExecutionCycleClosure({
          input: { ...fx.input, executionCycleClosureStore: closureStore },
          preparation: fx.preparation,
          policy: fx.policy,
          cycle: fx.cycle,
          entryDocument: fx.entryDocument,
          closeWindow: {
            startAt: fx.closeWindow.startAt,
            submitCutoffAt: fx.closeDocument.submissionCutoffAt,
            expiresAt: fx.closeDocument.expiresAt,
          },
          existing: closure,
          reconcile: Effect.succeed(recon),
          refreshReconciliation: Effect.succeed(recon),
        }),
      ).pipe(
        Effect.provide(entryInferenceFixtureLayer),
        Effect.provide(TestClock.layer()),
        withFixtureIntentStore({
          ...noProtection,
          read: () => Effect.succeed(Option.some(activeRecord)),
        }),
        withFixtureMutationStore({
          latest: (_id, op) => Effect.succeed(op === MutationOperation.Submit ? fx.accepted : undefined),
        }),
      ),
    )

    expect(result).toEqual({ _tag: 'Close', document: closure.document })
  })

  test('stale partial close survives restart after CancelAccepted, recovers exact remaining shares, and completes flat without double close', async () => {
    const fx = await buildClosingFixture()
    const filled = (fx.quantity * 60n) / 100n
    const remaining = fx.quantity - filled
    const cancelAcceptedAt = new Date(Date.parse(fx.exitAt) + 10_500).toISOString()
    const recoverAt = new Date(Date.parse(cancelAcceptedAt) + 2_000).toISOString()
    const settledAt = new Date(Date.parse(recoverAt) + 1_000).toISOString()

    const closure = Result.getOrThrow(
      makeExecutionCycleClosure({
        schemaVersion: legacyCycleClosureSchemaVersion,
        cycleId: fx.cycle.identity.cycleId,
        entryDecisionHash: fx.entryDocument.contentHash,
        document: fx.closeDocument,
        createdAt: fx.closeDocument.createdAt,
        expiresAt: fx.closeDocument.expiresAt,
      }),
    )
    const cancelAccepted: MutationEvent = {
      schemaVersion: 'bayn.paper-mutation-event.v1',
      eventId: '3'.repeat(64),
      mutationId: '4'.repeat(64),
      intentId: fx.closeIntent.intentId,
      sequence: 3,
      operation: MutationOperation.Cancel,
      eventType: MutationEventType.CancelAccepted,
      requestHash: Result.getOrThrow(
        canonicalHashV1Result({ intentId: fx.closeIntent.intentId, brokerOrderId: fx.accepted.brokerOrderId }),
      ),
      consistencyDelayMs: 1_000,
      brokerOrderId: fx.accepted.brokerOrderId ?? 'stale-discretionary-close',
      occurredAt: cancelAcceptedAt,
    }
    const baseRecover = fx.makeHeldFacts(recoverAt, remaining)
    const recoverRecon = withBrokerCut(baseRecover, {
      ...baseRecover.brokerState,
      orders: [
        ...baseRecover.brokerState.orders,
        {
          ...fx.openOrder,
          status: OrderStatus.PartiallyFilled,
          filledQuantityAtoms: String(filled),
          observedAt: recoverAt,
        },
      ],
    })
    const recoveringRecord: StoredIntent = {
      intent: {
        ...fx.closeIntent,
        state: IntentState.Unknown,
        riskDecisionId: fx.risk.evaluation.decision.decisionId,
      },
      decision: fx.risk.evaluation.decision,
      stateVersion: 4,
      updatedAt: cancelAcceptedAt,
    }

    // 1. After restart with CancelAccepted still unresolved, prepareMutationIntent MUST emit RECOVER_CANCEL.
    const recoverStep = await runWithConstruction(
      prepareMutationIntent(
        {
          ...fx.input,
          mutationPhase: 'CLOSE',
          executionCycleCloseSubmitCutoffAt: fx.closeDocument.submissionCutoffAt,
          executionCycleCloseExpiresAt: fx.closeDocument.expiresAt,
        },
        fx.preparation,
        fx.policy,
        fx.cycle,
        fx.closeDocument,
        Effect.succeed(recoverRecon),
        true,
        false,
        {
          now: Effect.succeed(recoverAt),
          restrictAuthority: () => Effect.die(new Error('Unexpected authority restriction')),
          readFacts: () =>
            Effect.succeed({
              snapshot: {
                contentHash: fx.closeDocument.bindings.snapshotContentHash,
                finalizedAt: fx.closeDocument.bindings.snapshotFinalizedAt,
              },
              reconciliation: recoverRecon,
              authority: { ...fx.authority, updatedAt: recoverAt },
              evaluatedAt: recoverAt,
            }),
        },
      ).pipe(
        withFixtureIntentStore({
          ...noProtection,
          read: () => Effect.succeed(Option.some(recoveringRecord)),
        }),
        withFixtureMutationStore({
          latest: (_id, op) =>
            Effect.succeed(
              op === MutationOperation.Submit
                ? fx.accepted
                : op === MutationOperation.Cancel
                  ? cancelAccepted
                  : undefined,
            ),
        }),
      ),
    )
    expect(recoverStep).toEqual({
      _tag: 'Execute',
      action: 'RECOVER_CANCEL',
      intentId: fx.closeIntent.intentId,
      observedAt: recoverAt,
    })

    // 2. Once canceled and reconciled with 40% remaining, ensureExecutionCycleClosure replans EXACTLY remaining shares.
    const canceledRecord: StoredIntent = {
      ...recoveringRecord,
      intent: { ...recoveringRecord.intent, state: IntentState.Terminal, terminalOutcome: TerminalOutcome.Canceled },
      updatedAt: settledAt,
    }
    const baseSettled = fx.makeHeldFacts(settledAt, remaining)
    const settledRecon = withBrokerCut(baseSettled, {
      ...baseSettled.brokerState,
      orders: [
        ...baseSettled.brokerState.orders,
        {
          ...fx.openOrder,
          status: OrderStatus.Canceled,
          filledQuantityAtoms: String(filled),
          observedAt: settledAt,
        },
      ],
    })
    let replans = 0
    const closureStore: ExecutionCycleClosureStoreShape = {
      read: () => Effect.succeed(Option.some(closure)),
      readLatestReplan: () => Effect.succeed(Option.none()),
      bind: () => Effect.die(new Error('Unexpected bind')),
      bindReplan: (value) =>
        Effect.sync(() => {
          replans += 1
          return value
        }),
      containsIntent: () => Effect.succeed(true),
    }
    const replan = await runWithConstruction(
      atTestTime(Date.parse(settledAt), () =>
        ensureExecutionCycleClosure({
          input: {
            ...fx.input,
            executionCycleClosureStore: closureStore,
            intradayMarketData: fx.marketWith((pricing) => Effect.succeed(fx.snapshotAt(pricing, fx.stopBid))),
          },
          preparation: fx.preparation,
          policy: fx.policy,
          cycle: fx.cycle,
          entryDocument: fx.entryDocument,
          closeWindow: {
            startAt: fx.closeWindow.startAt,
            submitCutoffAt: fx.closeDocument.submissionCutoffAt,
            expiresAt: fx.closeDocument.expiresAt,
          },
          existing: closure,
          reconcile: Effect.succeed(settledRecon),
          refreshReconciliation: Effect.succeed(settledRecon),
        }),
      ).pipe(
        Effect.provide(entryInferenceFixtureLayer),
        Effect.provide(TestClock.layer()),
        withFixtureIntentStore({
          ...noProtection,
          read: () => Effect.succeed(Option.some(canceledRecord)),
        }),
        withFixtureMutationStore({
          latest: (_id, op) =>
            Effect.succeed(
              op === MutationOperation.Submit
                ? fx.accepted
                : op === MutationOperation.Cancel
                  ? cancelAccepted
                  : undefined,
            ),
        }),
      ),
    )
    expect(replans).toBe(1)
    expect(replan._tag).toBe('Close')
    if (replan._tag !== 'Close') throw new Error('Expected replan')
    expect(replan.document.targetPlan.intentTargets[0]?.quantityAtoms).toBe(String(remaining))
    expect(replan.document.orderedIntentIds).not.toEqual(fx.closeDocument.orderedIntentIds)
  })

  test('workingCloseOrderCancelDueAt and documentWorkingCloseCancelDueAt enforce 10s cap only for non-profit DAY LIMIT closes', () => {
    const createdAt = '2026-09-04T14:31:00.000Z'
    const farExpiry = '2026-09-04T14:36:00.000Z'
    const nearExpiry = '2026-09-04T14:31:04.000Z'
    const tenSeconds = new Date(Date.parse(createdAt) + workingDiscretionaryCloseOrderMaxAgeMs).toISOString()

    expect(
      workingCloseOrderCancelDueAt({
        intent: { orderType: OrderType.Limit, timeInForce: TimeInForce.Day, createdAt },
        mutationPhase: 'CLOSE',
        submitExpiresAt: farExpiry,
      }),
    ).toBe(tenSeconds)

    // Respects tighter submitCutoffAt / riskDecisionExpiresAt.
    expect(
      workingCloseOrderCancelDueAt({
        intent: { orderType: OrderType.Limit, timeInForce: TimeInForce.Day, createdAt },
        mutationPhase: 'CLOSE',
        submitExpiresAt: nearExpiry,
      }),
    ).toBe(nearExpiry)

    // Leaves passive PROFIT_TARGET, crypto IOC, and ENTRY orders untouched.
    expect(
      workingCloseOrderCancelDueAt({
        intent: { orderType: OrderType.Limit, timeInForce: TimeInForce.Day, createdAt },
        mutationPhase: 'CLOSE',
        submitExpiresAt: farExpiry,
        profitHoldingDeadlineAt: '2026-09-04T14:45:00.000Z',
      }),
    ).toBeUndefined()
    expect(
      workingCloseOrderCancelDueAt({
        intent: { orderType: OrderType.Limit, timeInForce: TimeInForce.ImmediateOrCancel, createdAt },
        mutationPhase: 'CLOSE',
        submitExpiresAt: farExpiry,
      }),
    ).toBeUndefined()
    expect(
      workingCloseOrderCancelDueAt({
        intent: { orderType: OrderType.Limit, timeInForce: TimeInForce.Day, createdAt },
        mutationPhase: 'ENTRY',
        submitExpiresAt: farExpiry,
      }),
    ).toBeUndefined()

    const doc = {
      createdAt,
      targetPlan: {
        intentTargets: [
          { orderType: OrderType.Limit as const, timeInForce: TimeInForce.Day as const },
          { orderType: OrderType.Limit as const, timeInForce: TimeInForce.ImmediateOrCancel as const },
        ],
      },
      deltaRisk: [
        { evaluation: { decision: { expiresAt: farExpiry } } },
        { evaluation: { decision: { expiresAt: nearExpiry } } },
      ],
    }
    expect(documentWorkingCloseCancelDueAt(doc, farExpiry)).toBe(tenSeconds)
    expect(documentWorkingCloseCancelDueAt(doc, nearExpiry)).toBe(nearExpiry)
    expect(documentWorkingCloseCancelDueAt(doc, farExpiry, '2026-09-04T14:45:00.000Z')).toBeUndefined()
  })

  test('short discretionary cover close (BUY DAY Limit) cancels at 10s when stale and respects allowSubmit=false', async () => {
    const fx = await buildClosingFixture({ forceFlatTarget: true })
    const coverIntent = {
      ...fx.closeIntent,
      side: OrderSide.Buy,
      orderType: OrderType.Limit as const,
      timeInForce: TimeInForce.Day as const,
    }
    const checkAt = new Date(Date.parse(fx.exitAt) + 10_000).toISOString()
    expect(
      workingCloseOrderCancelDueAt({
        intent: coverIntent,
        mutationPhase: 'CLOSE',
        submitExpiresAt: fx.closeDocument.expiresAt,
      }),
    ).toBe(checkAt)
    expect(
      workingCloseOrderCancelDueAt({
        intent: coverIntent,
        mutationPhase: 'CLOSE',
        submitExpiresAt: fx.closeDocument.expiresAt,
        profitHoldingDeadlineAt: new Date(Date.parse(fx.exitAt) + 60_000).toISOString(),
      }),
    ).toBeUndefined()
  })

  test('expired unsubmitted close plan at/past submitCutoffAt does not replan and blocks with MissedSubmission', async () => {
    const fx = await buildClosingFixture()
    const pastCutoffAt = fx.closeDocument.submissionCutoffAt
    const closure = Result.getOrThrow(
      makeExecutionCycleClosure({
        schemaVersion: legacyCycleClosureSchemaVersion,
        cycleId: fx.cycle.identity.cycleId,
        entryDecisionHash: fx.entryDocument.contentHash,
        document: fx.closeDocument,
        createdAt: fx.closeDocument.createdAt,
        expiresAt: fx.closeDocument.expiresAt,
      }),
    )
    const approvedRecord: StoredIntent = {
      intent: {
        ...fx.closeIntent,
        state: IntentState.Approved,
        riskDecisionId: fx.risk.evaluation.decision.decisionId,
      },
      decision: fx.risk.evaluation.decision,
      stateVersion: 1,
      updatedAt: fx.exitAt,
    }
    let replans = 0
    const closureStore: ExecutionCycleClosureStoreShape = {
      read: () => Effect.succeed(Option.some(closure)),
      readLatestReplan: () => Effect.succeed(Option.none()),
      bind: () => Effect.die(new Error('Unexpected bind')),
      bindReplan: (value) =>
        Effect.sync(() => {
          replans += 1
          return value
        }),
      containsIntent: () => Effect.succeed(true),
    }
    const recon = fx.makeHeldFacts(pastCutoffAt, fx.quantity)
    const result = await runWithConstruction(
      atTestTime(Date.parse(pastCutoffAt), () =>
        ensureExecutionCycleClosure({
          input: { ...fx.input, executionCycleClosureStore: closureStore },
          preparation: fx.preparation,
          policy: fx.policy,
          cycle: fx.cycle,
          entryDocument: fx.entryDocument,
          closeWindow: {
            startAt: fx.closeWindow.startAt,
            submitCutoffAt: fx.closeDocument.submissionCutoffAt,
            expiresAt: fx.closeDocument.expiresAt,
          },
          existing: closure,
          reconcile: Effect.succeed(recon),
          refreshReconciliation: Effect.succeed(recon),
        }),
      ).pipe(
        Effect.provide(entryInferenceFixtureLayer),
        Effect.provide(TestClock.layer()),
        withFixtureIntentStore({
          ...noProtection,
          read: () => Effect.succeed(Option.some(approvedRecord)),
          commitClosing: () => Effect.die(new Error('Unexpected close commit')),
        }),
        withFixtureMutationStore({
          latest: () => Effect.succeed<MutationEvent | undefined>(undefined),
        }),
      ),
    )
    expect(replans).toBe(0)
    expect(result).toEqual({ _tag: 'Close', document: closure.document })

    const step = await runWithConstruction(
      prepareMutationIntent(
        {
          ...fx.input,
          mutationPhase: 'CLOSE',
          executionCycleCloseSubmitCutoffAt: fx.closeDocument.submissionCutoffAt,
          executionCycleCloseExpiresAt: fx.closeDocument.expiresAt,
        },
        fx.preparation,
        fx.policy,
        fx.cycle,
        fx.closeDocument,
        Effect.succeed(recon),
        false,
        false,
        {
          now: Effect.succeed(pastCutoffAt),
          restrictAuthority: () => Effect.die(new Error('Unexpected authority restriction')),
          readFacts: () =>
            Effect.succeed({
              snapshot: {
                contentHash: fx.closeDocument.bindings.snapshotContentHash,
                finalizedAt: fx.closeDocument.bindings.snapshotFinalizedAt,
              },
              reconciliation: recon,
              authority: { ...fx.authority, updatedAt: pastCutoffAt },
              evaluatedAt: pastCutoffAt,
            }),
        },
      ).pipe(
        withFixtureIntentStore({
          ...noProtection,
          read: () => Effect.succeed(Option.some(approvedRecord)),
          commitClosing: () => Effect.die(new Error('Unexpected close commit')),
        }),
        withFixtureMutationStore({
          latest: () => Effect.succeed<MutationEvent | undefined>(undefined),
        }),
      ),
    )
    expect(step).toEqual({
      _tag: 'Block',
      reason: CycleTerminalReason.MissedSubmission,
      observedAt: pastCutoffAt,
    })
  })
})

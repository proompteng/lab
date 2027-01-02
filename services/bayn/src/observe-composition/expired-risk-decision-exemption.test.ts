import { describe, expect, test } from 'bun:test'
import { Effect, Option, Result, Schema } from 'effect'
import { TestClock } from 'effect/testing'

import { BrokerRead } from '../broker/alpaca/model'
import { MutationOperation } from '../broker/alpaca-mutations/model'
import { AutonomousCycleSchema, CycleState, CycleTerminalReason } from '../cycle/model'
import { CycleStore } from '../cycle/store/model'
import { AuthorityRestrictionStore, type AuthorityRestrictionStoreShape } from '../db/execution-store/contract'
import { atTestTime } from '../effect-test-support'
import {
  IntentState,
  OrderStatus,
  TerminalOutcome,
  type Intent,
  type Order,
  type Position,
} from '../execution/contracts'
import type { BlockedCycleIntentStoreShape } from '../execution/intents/blocked-cycle'
import { IntentStore, planExecutionIntent } from '../execution/intents/domain'
import { MutationEventType, type MutationEvent } from '../execution/mutations/model'
import { SubmissionDenialReason } from '../execution/submission-denial'
import { WriterFence, type WriterFenceService } from '../execution/writer-fence'
import { canonicalHashV1Result } from '../hash'
import type { ExecutionDecisionDocument } from '../shadow-decision-contract'
import { TargetPlanStatus } from '../target-planner/index'
import {
  cycleStoreFixture,
  intentStoreFixture,
  noProtection,
  withFixtureMutationStore,
} from '../testing/execution-stores.test-support'
import { utcInstantFromEpochMillis } from '../time'
import { executePreparedMutationCycleStep } from './execution-cycle/bound-execution'
import {
  canRearmZeroExposureExpiredBlockedCycle,
  terminalizeBlockedExecutionCycle,
} from './execution-cycle/recovery-pass'
import {
  acceptedSubmit,
  accountId,
  calendarRead,
  decisionBrokerRead,
  executionLifecycleFixture,
  prepareStoredExecutionStep,
  provideJevTestServices,
  reconciliationResultAt,
  sandboxExecutionProgram,
  storedIntent,
  unusedExecutionStores,
  withEmptyCandidateObservations,
  withExecutionStores,
} from './observe-composition-harness.test-support'

const deniedSubmitEvent = (
  intent: Intent,
  occurredAt: string,
  denialReason: SubmissionDenialReason,
  suffix = '1',
): MutationEvent => ({
  schemaVersion: 'bayn.paper-mutation-event.v1',
  eventId: suffix.repeat(64),
  mutationId: '9'.repeat(64),
  intentId: intent.intentId,
  operation: MutationOperation.Submit,
  sequence: 1,
  eventType: MutationEventType.SubmitDenied,
  occurredAt,
  consistencyDelayMs: 0,
  requestHash: '8'.repeat(64),
  denialReason,
})

const makeTwoLegEntryFixture = async () => {
  const fixture = await executionLifecycleFixture()
  if (fixture.document.targetPlan.status !== TargetPlanStatus.Planned) {
    throw new Error('Expected planned targetPlan')
  }
  const target0 = fixture.document.targetPlan.targets[0]!
  const intentTarget0 = fixture.document.targetPlan.intentTargets[0]!
  const risk0 = fixture.document.deltaRisk[0]!
  const secondSymbol = target0.symbol === 'MSFT' ? 'AAPL' : 'MSFT'
  const target1 = { ...target0, symbol: secondSymbol }
  const intentTarget1 = { ...intentTarget0, symbol: secondSymbol }
  const authority = reconciliationResultAt(fixture.document.createdAt).riskContext.authority
  if (authority === null) throw new Error('Expected fixture authority state')
  const leg2 = await Effect.runPromise(
    planExecutionIntent(
      {
        schemaVersion: 'bayn.intent-plan.v3',
        ...intentTarget1,
        limitPriceMicros: risk0.limitPriceMicros,
        notionalLimitMicros: risk0.notionalLimitMicros,
        ...(risk0.protection === undefined ? {} : { protection: risk0.protection }),
        ...(fixture.document.replanGenerationHash === undefined
          ? {}
          : { replanGenerationHash: fixture.document.replanGenerationHash }),
        createdAt: fixture.document.createdAt,
      },
      { authority },
    ),
  )
  const { decisionId: _ignoredDecisionId, ...decision0Material } = risk0.evaluation.decision
  const decision1Material = {
    ...decision0Material,
    intentId: leg2.intentId,
  }
  const risk1DecisionId = Result.getOrThrow(canonicalHashV1Result(decision1Material))
  const risk1 = {
    ...risk0,
    intentId: leg2.intentId,
    evaluation: {
      ...risk0.evaluation,
      input: {
        ...risk0.evaluation.input,
        symbol: secondSymbol,
      },
      decision: {
        ...decision1Material,
        decisionId: risk1DecisionId,
      },
    },
  }
  const { contentHash: _ignoredHash, ...docBody } = fixture.document
  const updatedBody = {
    ...docBody,
    targetPlan: {
      ...fixture.document.targetPlan,
      targets: [target0, target1],
      intentTargets: [intentTarget0, intentTarget1] as [typeof intentTarget0, ...(typeof intentTarget0)[]],
    },
    deltaRisk: [risk0, risk1],
    orderedIntentIds: [fixture.intent.intentId, leg2.intentId],
  }
  const document: ExecutionDecisionDocument = {
    ...updatedBody,
    contentHash: Result.getOrThrow(canonicalHashV1Result(updatedBody)),
  }
  const boundCycle = Schema.decodeUnknownSync(AutonomousCycleSchema)({
    ...fixture.boundCycle,
    bindings: { ...fixture.boundCycle.bindings, decisionHash: document.contentHash },
  })
  return {
    fixture: { ...fixture, boundCycle },
    document,
    leg1: fixture.intent,
    leg2,
  }
}

const runBoundStep = (
  cycle: Awaited<ReturnType<typeof executionLifecycleFixture>>['boundCycle'],
  step: Parameters<typeof executePreparedMutationCycleStep>[1],
  deniedEvent: MutationEvent,
  closeOnly: boolean,
  observedAt: string,
  restrictions: string[],
) => {
  let submitted = false
  return Effect.runPromise(
    atTestTime(Date.parse(observedAt), () =>
      executePreparedMutationCycleStep(
        cycle,
        step,
        {
          _tag: 'Mutation',
          executionProgram: {
            ...sandboxExecutionProgram(),
            submit: () =>
              Effect.sync(() => {
                submitted = true
                return deniedEvent
              }),
          },
        },
        closeOnly,
      ),
    ).pipe(
      Effect.provideService(BrokerRead, decisionBrokerRead(calendarRead([]))),
      Effect.provideService(IntentStore, intentStoreFixture(noProtection)),
      Effect.provideService(CycleStore, cycleStoreFixture({})),
      withFixtureMutationStore({ latest: () => Effect.sync(() => (submitted ? deniedEvent : undefined)) }),
      withExecutionStores(unusedExecutionStores, {
        restrictAuthority: (reason) => Effect.sync(() => restrictions.push(reason)),
      }),
      Effect.provideService(WriterFence, { check: Effect.void, transaction: (effect) => effect }),
      withEmptyCandidateObservations,
      provideJevTestServices,
      Effect.provide(TestClock.layer()),
    ),
  )
}

describe('two-site ExpiredRiskDecision and ExecutionWindowExpired zero-exposure exemption', () => {
  test.each([SubmissionDenialReason.ExpiredRiskDecision, SubmissionDenialReason.ExecutionWindowExpired] as const)(
    'zero-exposure %s denial leaves authority unrestricted across Tick 1 (bound-execution), Tick 2 (mutation-intent-interpreter), and cycle block',
    async (denialReason) => {
      const fixture = await executionLifecycleFixture()
      const observedAt = utcInstantFromEpochMillis(Date.parse(fixture.document.createdAt) + 500)
      const approvedRecord = storedIntent(fixture.intent, IntentState.Approved, fixture.document.createdAt)

      // Tick 1 planning marks zero-exposure entry SUBMIT explicitly.
      const tick1Restrictions: string[] = []
      const tick1Step = await prepareStoredExecutionStep(fixture, approvedRecord, undefined, observedAt, {
        onRestriction: (reason) => tick1Restrictions.push(reason),
      })
      expect(tick1Step).toEqual({
        _tag: 'Execute',
        action: 'SUBMIT',
        intentId: fixture.intent.intentId,
        observedAt,
        submitExpiresAt: fixture.risk.evaluation.decision.expiresAt,
        zeroExposureEntry: true,
      })
      expect(tick1Restrictions).toEqual([])

      // Tick 1 execution (bound-execution.ts) receives pre-transmit expiry denial without restricting authority.
      const deniedEvent = deniedSubmitEvent(fixture.intent, observedAt, denialReason)
      const boundRestrictions: string[] = []
      const tick1Outcome = await runBoundStep(
        fixture.boundCycle,
        tick1Step as Extract<typeof tick1Step, { readonly _tag: 'Execute' }>,
        deniedEvent,
        false,
        observedAt,
        boundRestrictions,
      )
      expect(tick1Outcome._tag).toBe('PostMutationReconciliation')
      expect(boundRestrictions).toEqual([])

      // Tick 2 (mutation-intent-interpreter.ts) inspects terminal denied intent with zero exposure:
      // leaves authority unrestricted and emits Block { preserveAuthority: true }.
      const terminalRecord = storedIntent(
        { ...fixture.intent, state: IntentState.Terminal, terminalOutcome: TerminalOutcome.Rejected },
        IntentState.Terminal,
        observedAt,
      )
      const tick2ObservedAt = utcInstantFromEpochMillis(Date.parse(observedAt) + 1_000)
      const tick2Restrictions: string[] = []
      const tick2Step = await prepareStoredExecutionStep(fixture, terminalRecord, deniedEvent, tick2ObservedAt, {
        onRestriction: (reason) => tick2Restrictions.push(reason),
      })
      expect(tick2Step).toEqual({
        _tag: 'Block',
        reason: CycleTerminalReason.Risk,
        observedAt: tick2ObservedAt,
        preserveAuthority: true,
      })
      expect(tick2Restrictions).toEqual([])

      // Cycle block terminalization (recovery-pass.ts) blocks the cycle and terminalizes untouched approved intents
      // while preserving unrestricted authority_state.
      const terminalizeRestrictions: string[] = []
      let blockedCycleReason: CycleTerminalReason | undefined
      let terminalizedUntouchedCalls = 0
      const cycleStore = cycleStoreFixture({
        block: (_cycleId, reason, at) =>
          Effect.sync(() => {
            blockedCycleReason = reason
            return {
              cycle: { ...fixture.boundCycle, state: CycleState.Blocked, terminalReason: reason, updatedAt: at },
              changed: true,
            }
          }),
      })
      const blockedIntents: BlockedCycleIntentStoreShape = {
        terminalizeUntouchedApproved: () =>
          Effect.sync(() => {
            terminalizedUntouchedCalls += 1
            return { blockedIntentCount: 0, expiredIntentCount: 0, terminalIntentCount: 1 }
          }),
        settleCurrentTerminalGeneration: () => Effect.succeed({ _tag: 'NoTerminalGeneration' as const }),
      }
      const authorityStore: AuthorityRestrictionStoreShape = {
        restrictAuthority: (reason) => Effect.sync(() => terminalizeRestrictions.push(reason)),
      }
      const writerFence: WriterFenceService = {
        check: Effect.void,
        transaction: (effect) => effect,
      }
      const terminalized = await Effect.runPromise(
        terminalizeBlockedExecutionCycle(
          fixture.boundCycle,
          tick2Step as Extract<typeof tick2Step, { readonly _tag: 'Block' }>,
          fixture.input.authorityGenerationHash,
          blockedIntents,
        ).pipe(
          Effect.provideService(CycleStore, cycleStore),
          Effect.provideService(AuthorityRestrictionStore, authorityStore),
          Effect.provideService(WriterFence, writerFence),
        ),
      )
      expect(terminalized.outcome).toBe('RECOVERED')
      if (terminalized.outcome === 'RECOVERED') expect(terminalized.action).toBe('BLOCKED')
      expect(blockedCycleReason).toBe(CycleTerminalReason.Risk)
      expect(terminalizedUntouchedCalls).toBe(1)
      expect(terminalizeRestrictions).toEqual([])
    },
  )

  test('1-leg-filled 2-leg basket where Leg 2 gets ExpiredRiskDecision STILL restricts authority across both sites and never sets preserveAuthority', async () => {
    const { fixture, document, leg1, leg2 } = await makeTwoLegEntryFixture()
    const filledAt = utcInstantFromEpochMillis(Date.parse(document.createdAt) + 500)
    const observedAt = utcInstantFromEpochMillis(Date.parse(document.createdAt) + 1_000)
    const leg1FilledRecord = storedIntent(
      { ...leg1, state: IntentState.Terminal, terminalOutcome: TerminalOutcome.Filled },
      IntentState.Terminal,
      filledAt,
    )
    const leg1Accepted = acceptedSubmit(leg1, 'broker-order-leg1', filledAt)
    const leg1OpenPosition: Position = {
      schemaVersion: 'bayn.position.v2',
      accountId,
      symbol: leg1.symbol,
      quantityAtoms: leg1.quantityAtoms,
      averageEntryPriceMicros: '100000000',
      costBasisMicros: '100000000',
      marketPriceMicros: '100000000',
      marketValueMicros: '100000000',
      unrealizedPnlMicros: '0',
      observedAt,
    }
    const leg2ApprovedRecord = storedIntent(leg2, IntentState.Approved, document.createdAt)

    // Tick 1 planning for Leg 2 MUST NOT mark zeroExposureEntry because Leg 1 already filled / position is open.
    const leg2SubmitStep = await prepareStoredExecutionStep(fixture, leg2ApprovedRecord, undefined, observedAt, {
      document,
      records: new Map([
        [leg1.intentId, leg1FilledRecord],
        [leg2.intentId, leg2ApprovedRecord],
      ]),
      latestSubmits: new Map([
        [leg1.intentId, leg1Accepted],
        [leg2.intentId, undefined],
      ]),
      reconciledPositions: [leg1OpenPosition],
    })
    expect(leg2SubmitStep).toEqual({
      _tag: 'Execute',
      action: 'SUBMIT',
      intentId: leg2.intentId,
      observedAt,
      submitExpiresAt: document.deltaRisk[1]!.evaluation.decision.expiresAt,
    })
    expect('zeroExposureEntry' in leg2SubmitStep).toBe(false)

    // Tick 1 execution (bound-execution.ts) MUST still restrict authority on Leg 2 ExpiredRiskDecision!
    const leg2Denied = deniedSubmitEvent(leg2, observedAt, SubmissionDenialReason.ExpiredRiskDecision, '2')
    const boundRestrictions: string[] = []
    await runBoundStep(
      fixture.boundCycle,
      leg2SubmitStep as Extract<typeof leg2SubmitStep, { readonly _tag: 'Execute' }>,
      leg2Denied,
      false,
      observedAt,
      boundRestrictions,
    )
    expect(boundRestrictions).toHaveLength(1)

    // Tick 2 (mutation-intent-interpreter.ts) MUST still restrict authority when Leg 1 filled and Leg 2 denied!
    const leg2TerminalRecord = storedIntent(
      { ...leg2, state: IntentState.Terminal, terminalOutcome: TerminalOutcome.Rejected },
      IntentState.Terminal,
      observedAt,
    )
    const tick2ObservedAt = utcInstantFromEpochMillis(Date.parse(document.submissionCutoffAt) + 1_000)
    const tick2Restrictions: string[] = []
    const tick2Step = await prepareStoredExecutionStep(fixture, leg2TerminalRecord, leg2Denied, tick2ObservedAt, {
      document,
      records: new Map([
        [leg1.intentId, leg1FilledRecord],
        [leg2.intentId, leg2TerminalRecord],
      ]),
      latestSubmits: new Map([
        [leg1.intentId, leg1Accepted],
        [leg2.intentId, leg2Denied],
      ]),
      reconciledPositions: [leg1OpenPosition],
      onRestriction: (reason) => tick2Restrictions.push(reason),
    })
    expect(tick2Restrictions).toHaveLength(1)
    expect(tick2Step).toEqual({
      _tag: 'Block',
      reason: CycleTerminalReason.Risk,
      observedAt: tick2ObservedAt,
    })
    expect('preserveAuthority' in tick2Step).toBe(false)
  })

  test('2-leg basket where Leg 1 is open/pending and Leg 2 gets ExpiredRiskDecision STILL triggers entryBasketFailed partner cancel', async () => {
    const { fixture, document, leg1, leg2 } = await makeTwoLegEntryFixture()
    const submittedAt = utcInstantFromEpochMillis(Date.parse(document.createdAt) + 500)
    const observedAt = utcInstantFromEpochMillis(Date.parse(document.createdAt) + 1_000)
    const leg1PendingRecord = storedIntent(
      { ...leg1, state: IntentState.Acknowledged },
      IntentState.Acknowledged,
      submittedAt,
    )
    const leg1Accepted = acceptedSubmit(leg1, 'broker-order-leg1-open', submittedAt)
    const leg1OpenOrder: Order = {
      schemaVersion: 'bayn.order.v3',
      accountId,
      brokerOrderId: 'broker-order-leg1-open',
      clientOrderId: leg1.clientOrderId,
      intentId: leg1.intentId,
      symbol: leg1.symbol,
      side: leg1.side,
      orderType: leg1.orderType,
      timeInForce: leg1.timeInForce,
      quantityAtoms: leg1.quantityAtoms,
      filledQuantityAtoms: '0',
      ...(leg1.limitPriceMicros === undefined ? {} : { limitPriceMicros: leg1.limitPriceMicros }),
      status: OrderStatus.New,
      observedAt,
    }
    const leg2Denied = deniedSubmitEvent(leg2, observedAt, SubmissionDenialReason.ExpiredRiskDecision, '3')
    const leg2TerminalRecord = storedIntent(
      { ...leg2, state: IntentState.Terminal, terminalOutcome: TerminalOutcome.Rejected },
      IntentState.Terminal,
      observedAt,
    )
    const step = await prepareStoredExecutionStep(fixture, leg1PendingRecord, leg1Accepted, observedAt, {
      document,
      records: new Map([
        [leg1.intentId, leg1PendingRecord],
        [leg2.intentId, leg2TerminalRecord],
      ]),
      latestSubmits: new Map([
        [leg1.intentId, leg1Accepted],
        [leg2.intentId, leg2Denied],
      ]),
      reconciledOrders: [leg1OpenOrder],
    })
    // entryBasketFailed cancels the working Leg 1 partner order immediately!
    expect(step).toEqual({
      _tag: 'Execute',
      action: 'CANCEL',
      intentId: leg1.intentId,
      observedAt,
    })
  })

  test('close-only ExpiredRiskDecision and non-expiry entry denial STILL restrict authority', async () => {
    const fixture = await executionLifecycleFixture()
    const observedAt = utcInstantFromEpochMillis(Date.parse(fixture.document.createdAt) + 500)

    // Close-only submit step with ExpiredRiskDecision MUST restrict authority even if zeroExposureEntry were passed.
    const closeRestrictions: string[] = []
    const expiredEvent = deniedSubmitEvent(fixture.intent, observedAt, SubmissionDenialReason.ExpiredRiskDecision, '4')
    await runBoundStep(
      fixture.boundCycle,
      {
        _tag: 'Execute',
        action: 'SUBMIT',
        intentId: fixture.intent.intentId,
        observedAt,
        submitExpiresAt: fixture.risk.evaluation.decision.expiresAt,
        zeroExposureEntry: true,
      },
      expiredEvent,
      true,
      observedAt,
      closeRestrictions,
    )
    expect(closeRestrictions).toHaveLength(1)

    // Non-expiry entry denial (BrokerStateStale) MUST still restrict authority even with zero exposure.
    const staleRestrictions: string[] = []
    const staleEvent = deniedSubmitEvent(fixture.intent, observedAt, SubmissionDenialReason.BrokerStateStale, '5')
    await runBoundStep(
      fixture.boundCycle,
      {
        _tag: 'Execute',
        action: 'SUBMIT',
        intentId: fixture.intent.intentId,
        observedAt,
        submitExpiresAt: fixture.risk.evaluation.decision.expiresAt,
        zeroExposureEntry: true,
      },
      staleEvent,
      false,
      observedAt,
      staleRestrictions,
    )
    expect(staleRestrictions).toHaveLength(1)
  })

  test('canRearmZeroExposureExpiredBlockedCycle allows same-generation rearm strictly for zero-exposure pre-transmit expiry', async () => {
    const fixture = await executionLifecycleFixture()
    const observedAt = utcInstantFromEpochMillis(Date.parse(fixture.document.createdAt) + 500)
    const blockedCycle = Schema.decodeUnknownSync(AutonomousCycleSchema)({
      ...fixture.boundCycle,
      state: CycleState.Blocked,
      terminalAt: observedAt,
      terminalReason: CycleTerminalReason.Risk,
      stateVersion: fixture.boundCycle.stateVersion + 1,
      updatedAt: observedAt,
    })
    const terminalRejectedRecord = storedIntent(
      fixture.intent,
      IntentState.Terminal,
      observedAt,
      TerminalOutcome.Rejected,
    )
    const checkRearm = (opts: {
      readonly cycle?: typeof blockedCycle
      readonly document?: ExecutionDecisionDocument
      readonly intents?: Map<string, ReturnType<typeof storedIntent>>
      readonly latestSubmits?: Map<string, MutationEvent>
      readonly latestCancels?: Map<string, MutationEvent>
      readonly positions?: readonly Position[]
      readonly orders?: readonly Order[]
    }) =>
      Effect.runPromise(
        canRearmZeroExposureExpiredBlockedCycle(
          opts.cycle ?? blockedCycle,
          opts.document ?? fixture.document,
          reconciliationResultAt(observedAt, 0, 0, opts.positions ?? [], opts.orders ?? []),
        ).pipe(
          Effect.provideService(
            IntentStore,
            intentStoreFixture({
              read: (intentId) => Effect.succeed(Option.fromUndefinedOr(opts.intents?.get(intentId))),
            }),
          ),
          withFixtureMutationStore({
            latest: (intentId, operation) =>
              Effect.succeed(
                operation === MutationOperation.Cancel
                  ? opts.latestCancels?.get(intentId)
                  : opts.latestSubmits?.get(intentId),
              ),
          }),
        ),
      )

    const baseIntents = new Map([[fixture.intent.intentId, terminalRejectedRecord]])
    // 1. Both pre-transmit expiry reasons with zero exposure rearm on the same authority generation.
    for (const reason of [SubmissionDenialReason.ExpiredRiskDecision, SubmissionDenialReason.ExecutionWindowExpired]) {
      expect(
        await checkRearm({
          intents: baseIntents,
          latestSubmits: new Map([
            [fixture.intent.intentId, deniedSubmitEvent(fixture.intent, observedAt, reason, 'a')],
          ]),
        }),
      ).toBe(true)
    }

    // 2. Non-expiry SubmitDenied fails closed.
    expect(
      await checkRearm({
        intents: baseIntents,
        latestSubmits: new Map([
          [
            fixture.intent.intentId,
            deniedSubmitEvent(fixture.intent, observedAt, SubmissionDenialReason.BrokerStateStale, 'b'),
          ],
        ]),
      }),
    ).toBe(false)

    // 3. Open broker position in target symbol fails closed.
    const expiredSubmits = new Map([
      [
        fixture.intent.intentId,
        deniedSubmitEvent(fixture.intent, observedAt, SubmissionDenialReason.ExpiredRiskDecision, 'c'),
      ],
    ])
    const openPosition: Position = {
      schemaVersion: 'bayn.position.v2',
      accountId,
      symbol: fixture.intent.symbol,
      quantityAtoms: '1000000000',
      averageEntryPriceMicros: '100000000',
      costBasisMicros: '100000000',
      marketPriceMicros: '100000000',
      marketValueMicros: '100000000',
      unrealizedPnlMicros: '0',
      observedAt,
    }
    expect(
      await checkRearm({
        intents: baseIntents,
        latestSubmits: expiredSubmits,
        positions: [openPosition],
      }),
    ).toBe(false)

    // 4. Close-only decision fails closed.
    const closeOnlyDoc: ExecutionDecisionDocument = {
      ...fixture.document,
      deltaRisk: fixture.document.deltaRisk.map((risk) =>
        risk.facts === undefined
          ? risk
          : { ...risk, facts: { ...risk.facts, state: { ...risk.facts.state, closeOnly: true } } },
      ),
    }
    expect(
      await checkRearm({
        document: closeOnlyDoc,
        intents: baseIntents,
        latestSubmits: expiredSubmits,
      }),
    ).toBe(false)

    // 5. Non-BLOCKED_RISK terminal reason fails closed.
    expect(
      await checkRearm({
        cycle: { ...blockedCycle, terminalReason: CycleTerminalReason.Authority },
        intents: baseIntents,
        latestSubmits: expiredSubmits,
      }),
    ).toBe(false)

    // 6. Multi-leg basket: 1 filled leg + 1 expired leg fails closed; 1 expired leg + 1 untouched terminalized leg rearms.
    const { leg1, leg2, document: twoLegDoc } = await makeTwoLegEntryFixture()
    const twoLegBlocked = Schema.decodeUnknownSync(AutonomousCycleSchema)({
      ...blockedCycle,
      bindings: { ...blockedCycle.bindings, decisionHash: twoLegDoc.contentHash },
    })
    const leg1FilledRecord = storedIntent(leg1, IntentState.Terminal, observedAt, TerminalOutcome.Filled)
    const leg2DeniedRecord = storedIntent(leg2, IntentState.Terminal, observedAt, TerminalOutcome.Rejected)
    const leg2DeniedSubmit = deniedSubmitEvent(leg2, observedAt, SubmissionDenialReason.ExpiredRiskDecision, 'd')
    expect(
      await checkRearm({
        cycle: twoLegBlocked,
        document: twoLegDoc,
        intents: new Map([
          [leg1.intentId, leg1FilledRecord],
          [leg2.intentId, leg2DeniedRecord],
        ]),
        latestSubmits: new Map([
          [leg1.intentId, acceptedSubmit(leg1, 'ord-leg1-filled', observedAt)],
          [leg2.intentId, leg2DeniedSubmit],
        ]),
      }),
    ).toBe(false)

    const leg1UntouchedExpiredRecord = storedIntent(leg1, IntentState.Terminal, observedAt, TerminalOutcome.Expired)
    expect(
      await checkRearm({
        cycle: twoLegBlocked,
        document: twoLegDoc,
        intents: new Map([
          [leg1.intentId, leg1UntouchedExpiredRecord],
          [leg2.intentId, leg2DeniedRecord],
        ]),
        latestSubmits: new Map([[leg2.intentId, leg2DeniedSubmit]]),
      }),
    ).toBe(true)
  })
})

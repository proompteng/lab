import { expect } from 'bun:test'
import { Cause, Clock, Deferred, Effect, Exit, Option, Result } from 'effect'
import { TestClock } from 'effect/testing'

import { OrderStatus } from '../../broker/alpaca/model'
import { verifyProtectionGroup } from '../../broker/alpaca/protection-group'
import { BrokerEnvironment } from '../../broker/identity'
import { MutationOperation } from '../../broker/alpaca-mutations/model'
import { executeNativeExecutionAdvance } from '../../composition/native-execution-runtime'
import { makeStrategyProtocolHashResult } from '../../contracts'
import { ExecutionControllerStatusStoreLive } from '../../db/execution-controller-status-postgres'
import type { AdvanceExecutionCommand } from '../../execution/advance'
import { makeResearchCapitalActivationRequest, researchCapitalGrantProof } from '../../execution/configuration'
import { Authority, KillState, ReconciliationStatus } from '../../execution/contracts'
import { executionControllerPlanHash } from '../../execution/controller-plan'
import {
  ExecutionControllerStatusStore,
  executionControllerStatusHasCompletion,
  type ExecutionControllerStatus,
} from '../../execution/controller-status'
import { MutationEventType } from '../../execution/mutations/model'
import { SubmissionDenialReason } from '../../execution/submission-denial'
import { canonicalHashV1Result } from '../../hash'
import { observedQuoteAt } from '../../market-data/streaming/projection'
import { OperationDeadlineClock } from '../../operation-timeout'
import { currentUtcInstant, utcInstantFromEpochMillis } from '../../time'
import type { RuntimeScenarioContext } from './harness.test-support'
import { makeRecoveryScenarioHarness } from './recovery-harness.test-support'

export const runRecoveryRuntimeScenario = (ctx: RuntimeScenarioContext) =>
  Effect.gen(function* () {
    const {
      flags: { scenario, acceptedCancel },
      prepared: { protocol, closeAtMs, closeArrivals, strategyRuntime, accountId, config },
      sql,
      getCursor,
      advanceCursorArrivals,
      broker,
      runtime,
    } = ctx

    if (scenario !== 'recovery' && scenario !== 'recovery-filled' && !acceptedCancel) return undefined

    const {
      advanceBy,
      store,
      intents,
      mutations,
      readAuthority,
      reconcile,
      settle,
      reconciliationConflicts,
      cancelRecoveryCalls,
      getLostResponses,
      submitResponseLost,
      openGeneration,
    } = yield* makeRecoveryScenarioHarness(ctx)

    if (acceptedCancel) {
      const healthy = yield* openGeneration(runtime.authorityGenerationHash, 'Mutation')
      for (let pass = 0; pass < 20 && cancelRecoveryCalls.submit === 0; pass++) {
        yield* advanceBy(1000)
        yield* healthy.advance
      }
      expect(cancelRecoveryCalls.submit).toBe(1)
      const [entry] = yield* sql<{
        intent_id: string
      }>`SELECT intent_id FROM intents WHERE account_id=${accountId}`
      if (entry === undefined) throw new Error('Missing accepted-cancel fixture entry')
      const accepted = yield* healthy.program.cancel(entry.intent_id, 1000)
      expect(accepted.eventType).toBe(MutationEventType.CancelAccepted)
      expect(yield* sql`SELECT state, terminal_outcome FROM intents WHERE intent_id=${entry.intent_id}`).toEqual([
        { state: 'ACKNOWLEDGED', terminal_outcome: null },
      ])
      const history = yield* sql`SELECT * FROM mutation_events ORDER BY event_id`
      const generation = yield* store.authorityGeneration.readResearchAuthorityGeneration(
        runtime.authorityGenerationHash,
      )
      const lookupBeforePreflight = cancelRecoveryCalls.lookup
      yield* advanceBy(1000)
      // The real driver's post-mutation continuation must reconcile and restrict before lookup.
      // The lookup adapter above inspects those durable boundaries before returning any order evidence.
      yield* healthy.advance
      expect(cancelRecoveryCalls.lookup).toBe(lookupBeforePreflight + 1)
      const found = yield* mutations.latest(entry.intent_id, MutationOperation.Cancel)
      if (found === undefined) throw new Error('Missing driver cancel recovery event')
      expect(found.eventType).toBe(
        scenario === 'accepted-cancel-lookup-failed'
          ? MutationEventType.RecoveryUnknown
          : MutationEventType.RecoveryFound,
      )
      const restricted = yield* readAuthority
      expect(restricted).toMatchObject({
        generationHash: runtime.authorityGenerationHash,
        maximum: Authority.Execution,
        effective: Authority.Observe,
        kill: KillState.Active,
      })
      expect(yield* settle).toEqual({ _tag: 'NotRequired' })
      expect(yield* readAuthority).toEqual(restricted)
      expect(yield* healthy.needsRebind).toBe(true)

      const recovery = yield* openGeneration(runtime.authorityGenerationHash, 'CloseOnly')
      const lookupBeforeRecovery = cancelRecoveryCalls.lookup
      // A lookup may resolve the intent, but it must not clear the restriction or grant a new generation.
      expect(yield* readAuthority).toEqual(restricted)
      expect(cancelRecoveryCalls).toMatchObject({ submit: 1, cancel: 1 })
      if (scenario !== 'accepted-cancel-terminal') {
        const reconciliationCount = sql<{ count: number }>`SELECT count(*)::int AS count
          FROM reconciliations WHERE account_id=${accountId}`.pipe(
          Effect.map(([row]) => {
            if (row === undefined) throw new Error('Missing persisted reconciliation count')
            return row.count
          }),
        )
        for (let pass = 0; pass < 3; pass++) {
          const lookupUnavailable = scenario === 'accepted-cancel-lookup-failed'
          // Make the driver's normal reconciliation cadence due while only the isolated lookup is unavailable.
          yield* advanceBy(lookupUnavailable ? config.operationTimeoutMs : 1000)
          const beforeReconciliations = lookupUnavailable ? yield* reconciliationCount : undefined
          yield* recovery.advance
          if (beforeReconciliations !== undefined) {
            // This must come before runtime.reconcile below; that manual call used to mask driver starvation.
            expect(yield* reconciliationCount).toBeGreaterThan(beforeReconciliations)
            expect((yield* mutations.latest(entry.intent_id, MutationOperation.Cancel))?.eventType).toBe(
              MutationEventType.RecoveryUnknown,
            )
            expect(cancelRecoveryCalls).toMatchObject({ submit: 1, cancel: 1 })
          }
          expect(yield* readAuthority).toMatchObject({
            generationHash: runtime.authorityGenerationHash,
            effective: Authority.Observe,
            kill: KillState.Active,
          })
          expect(yield* sql`SELECT count(*)::int AS count FROM intents WHERE state='TERMINAL'`).toEqual([{ count: 0 }])
          expect((yield* runtime.reconcile).riskContext.unknownMutationCount).toBe(1)
          expect(yield* settle).toEqual({ _tag: 'NotRequired' })
        }
        expect(yield* recovery.needsRebind).toBe(false)
      } else {
        expect(yield* sql`SELECT state, terminal_outcome FROM intents WHERE intent_id=${entry.intent_id}`).toEqual([
          { state: 'TERMINAL', terminal_outcome: 'CANCELED' },
        ])
        const replay = yield* recovery.program.recover(entry.intent_id, MutationOperation.Cancel)
        expect(replay.eventId).toBe(found.eventId)
        expect(cancelRecoveryCalls.lookup).toBe(lookupBeforeRecovery)
        yield* advanceBy(1)
        const exact = yield* runtime.reconcile
        expect(exact.report.reconciliation.status).toBe(ReconciliationStatus.Exact)
        expect(exact.riskContext.unknownMutationCount).toBe(0)
        expect(yield* readAuthority).toEqual(restricted)
        for (let pass = 0; pass < 20 && !(yield* recovery.needsRebind); pass++) {
          yield* advanceBy(1000)
          yield* recovery.advance
        }
        expect(yield* recovery.needsRebind).toBe(true)
        expect(yield* readAuthority).toMatchObject({
          maximum: Authority.Observe,
          effective: Authority.Observe,
          kill: KillState.Clear,
        })
        expect((yield* readAuthority).generationHash).not.toBe(runtime.authorityGenerationHash)
        expect(yield* settle).toEqual({ _tag: 'NotRequired' })
      }
      expect(cancelRecoveryCalls).toMatchObject({ submit: 1, cancel: 1 })
      expect(yield* sql`SELECT count(*)::int AS count FROM intents`).toEqual([{ count: 1 }])
      expect((yield* broker.snapshot).fills).toHaveLength(0)
      expect((yield* broker.snapshot).ledger.positions).toHaveLength(0)
      expect(yield* store.authorityGeneration.readResearchAuthorityGeneration(runtime.authorityGenerationHash)).toEqual(
        generation,
      )
      const retained = yield* sql`SELECT * FROM mutation_events ORDER BY event_id`
      expect(
        retained.filter((event) => history.some((original) => original['event_id'] === event['event_id'])),
      ).toEqual([...history])
      return { _tag: 'Recovery' as const }
    }

    const deadlineClock = yield* TestClock.make()
    yield* Deferred.await(submitResponseLost).pipe(
      Effect.andThen(deadlineClock.adjust(3000)),
      Effect.forkChild({ startImmediately: true }),
    )
    const healthy = yield* openGeneration(runtime.authorityGenerationHash, 'Mutation', true)
    const controllerStatuses = yield* ExecutionControllerStatusStore.pipe(
      Effect.provide(ExecutionControllerStatusStoreLive),
    )
    const controllerKey = Result.getOrThrow(canonicalHashV1Result({ accountId }))
    let sequence = 0
    let abandoned: ExecutionControllerStatus | undefined
    let crashedCommand: AdvanceExecutionCommand | undefined
    const interruptedStatusStore = {
      ...controllerStatuses,
      project: (candidate: ExecutionControllerStatus) => {
        if (getLostResponses() === 0) return controllerStatuses.project(candidate)
        abandoned = candidate
        return Effect.die('simulated worker loss before controller completion projection')
      },
    }
    const recoveryAdvances = []
    for (let attempt = 0; attempt < 20 && getLostResponses() === 0; attempt++) {
      yield* advanceBy(1000)
      const command: AdvanceExecutionCommand = {
        controllerKey,
        epoch: 1,
        sequence,
        issuedAt: yield* currentUtcInstant,
        sourceRevision: config.build.sourceRevision,
      }
      const advance = yield* Effect.exit(
        executeNativeExecutionAdvance(
          command,
          { advance: healthy.advance, nextDelayMs: 1000 },
          interruptedStatusStore,
          executionControllerPlanHash,
        ).pipe(Effect.provideService(OperationDeadlineClock, deadlineClock)),
      )
      if (Exit.isFailure(advance)) {
        expect(Cause.pretty(advance.cause)).toContain('simulated worker loss before controller completion projection')
        crashedCommand = command
      } else {
        recoveryAdvances.push(
          'observationSummary' in advance.value ? advance.value.observationSummary : advance.value.observation,
        )
        sequence += 1
      }
    }
    expect(getLostResponses(), JSON.stringify(recoveryAdvances)).toBe(1)
    if (crashedCommand === undefined || abandoned === undefined || !executionControllerStatusHasCompletion(abandoned))
      throw new Error('Missing pre-projection crash')
    const beforeProjection = yield* controllerStatuses.read(controllerKey)
    expect(beforeProjection?.nextSequence ?? 0).toBe(crashedCommand.sequence)
    const readCompletionObservations = sql<{ id: string; status: unknown }>`
      SELECT observation_id::text AS id, replay_controller_status(o) AS status
      FROM execution_controller_observations o
      WHERE controller_key=${controllerKey} AND (status->>'epoch')::bigint=${crashedCommand.epoch}
        AND (status->>'last_sequence')::bigint=${crashedCommand.sequence}
      ORDER BY observation_id`
    expect(yield* readCompletionObservations).toEqual([])
    const originalMutations = yield* sql`SELECT intent_id, request_hash FROM mutation_events
      WHERE event_type = 'SUBMIT_STARTED' ORDER BY intent_id`
    expect(originalMutations).toHaveLength(1)
    const originalOrderIds = (yield* broker.snapshot).orders.map(({ order }) => order.clientOrderId)
    yield* advanceBy(1000)
    const restarted = yield* openGeneration(runtime.authorityGenerationHash, 'Mutation')
    const replayCommand = { ...crashedCommand, issuedAt: yield* currentUtcInstant }
    expect(replayCommand.issuedAt).not.toBe(crashedCommand.issuedAt)
    const committed = yield* executeNativeExecutionAdvance(
      replayCommand,
      { advance: restarted.advance, nextDelayMs: 1000 },
      controllerStatuses,
      executionControllerPlanHash,
    ).pipe(Effect.provideService(OperationDeadlineClock, deadlineClock))
    expect(yield* restarted.needsRebind).toBe(true)
    expect(
      yield* sql`SELECT intent_id, request_hash FROM mutation_events
      WHERE event_type = 'SUBMIT_STARTED' ORDER BY intent_id`,
    ).toEqual(originalMutations)
    expect((yield* broker.snapshot).orders.map(({ order }) => order.clientOrderId)).toEqual(originalOrderIds)
    const persistedStatus = yield* controllerStatuses.read(controllerKey)
    if (persistedStatus === null || !executionControllerStatusHasCompletion(persistedStatus))
      throw new Error('Missing persisted controller completion status')
    expect(persistedStatus.lastPass?.executionIssuedAt).toBe(replayCommand.issuedAt)
    expect(committed.outcome.receiptHash).not.toBe(abandoned.lastReceiptHash)
    const committedObservations = yield* readCompletionObservations
    expect(committedObservations).toHaveLength(1)
    expect(committedObservations[0]?.status).toEqual(
      expect.objectContaining({
        controller_key: controllerKey,
        plan_hash: executionControllerPlanHash,
        active: true,
        epoch: crashedCommand.epoch,
        next_sequence: crashedCommand.sequence + 1,
        last_sequence: crashedCommand.sequence,
        last_outcome: committed.outcome._tag,
        last_receipt_hash: committed.outcome.receiptHash,
        last_pass: persistedStatus.lastPass,
      }),
    )
    expect(yield* controllerStatuses.project(abandoned).pipe(Effect.flip)).toMatchObject({ failure: 'conflict' })
    expect(
      yield* executeNativeExecutionAdvance(
        { ...crashedCommand, issuedAt: utcInstantFromEpochMillis(Date.parse(replayCommand.issuedAt) + 60_000) },
        {
          advance: Effect.die('A committed receipt must replay without advancing the broker'),
          nextDelayMs: 1000,
        },
        controllerStatuses,
        executionControllerPlanHash,
      ),
    ).toEqual(committed)
    expect(yield* readCompletionObservations).toEqual(committedObservations)
    const restricted = yield* readAuthority
    expect(restricted).toMatchObject({
      maximum: Authority.Execution,
      effective: Authority.Observe,
      kill: KillState.Active,
    })
    expect((yield* broker.snapshot).fills).toHaveLength(scenario === 'recovery-filled' ? 1 : 0)
    const liveClock = yield* TestClock.withLive(Clock.clockWith(Effect.succeed))
    const recovery = yield* openGeneration(runtime.authorityGenerationHash, 'CloseOnly')
    const concurrentRecovery = yield* openGeneration(runtime.authorityGenerationHash, 'CloseOnly')
    let lastRecovery
    let protectionRestored = scenario !== 'recovery-filled'
    let closeWindowReached = false
    for (let attempt = 0; attempt < 20 && !(yield* recovery.needsRebind); attempt++) {
      // Concurrent controllers may need separate passes to recover, cancel, and reconcile the entry.
      // Reach durable protection before moving the market to the liquidation window.
      if (!closeWindowReached && attempt >= 3 && protectionRestored) {
        yield* advanceBy(closeAtMs - (yield* Clock.currentTimeMillis))
        yield* advanceCursorArrivals(closeArrivals)
        closeWindowReached = true
      } else {
        if (!closeWindowReached && scenario === 'recovery-filled') {
          const nextAt = (yield* Clock.currentTimeMillis) + 1000
          const quote = observedQuoteAt(getCursor().projection, 'AAPL', nextAt)
          if (quote === undefined) throw new Error('Missing recovery protection quote')
          expect(nextAt - Date.parse(quote.value.eventAt), JSON.stringify(lastRecovery)).toBeLessThanOrEqual(
            protocol.maximumQuoteAgeMs,
          )
        }
        yield* advanceBy(1000)
      }
      lastRecovery = yield* Effect.all([recovery.advance, concurrentRecovery.advance], { concurrency: 2 }).pipe(
        Effect.provideService(OperationDeadlineClock, liveClock),
      )
      if (!closeWindowReached && scenario === 'recovery-filled') {
        const acceptedProtection = yield* sql<{ intent_id: string }>`SELECT i.intent_id FROM intents i
          JOIN risk_decisions r ON r.decision_id=i.risk_decision_id
          WHERE i.account_id=${accountId} AND i.side='SELL' AND i.protection->>'_tag'='Oco'
            AND i.state='ACKNOWLEDGED' AND i.terminal_outcome IS NULL AND r.outcome='APPROVED'
            AND EXISTS (SELECT 1 FROM mutation_events e WHERE e.intent_id=i.intent_id
              AND e.event_type='SUBMIT_ACCEPTED')`
        expect(acceptedProtection.length).toBeLessThanOrEqual(1)
        protectionRestored = false
        for (const accepted of acceptedProtection) {
          const intent = Option.getOrThrow(yield* intents.read(accepted.intent_id)).intent
          if (intent.protection?._tag !== 'Oco') throw new Error('Missing retained recovery Oco terms')
          const protectedState = yield* broker.snapshot
          expect(protectedState.fills).toHaveLength(1)
          expect(protectedState.ledger.positions).toHaveLength(1)
          const position = protectedState.ledger.positions[0]
          const parent = protectedState.orders.find(({ order }) => order.clientOrderId === intent.clientOrderId)?.order
          if (position === undefined || parent === undefined) throw new Error('Missing recovery protection group')
          expect(position.symbol).toBe(intent.symbol)
          expect(position.quantityAtoms).toBe(intent.quantityAtoms)
          expect(parent.accountId).toBe(accountId)
          const children = protectedState.orders
            .filter(({ order }) => order.parentBrokerOrderId === parent.brokerOrderId)
            .map(({ order }) => order)
          Result.getOrThrow(
            verifyProtectionGroup(
              { ...parent, legs: children },
              { symbol: position.symbol, quantityAtoms: position.quantityAtoms, protection: intent.protection },
            ),
          )
          expect(parent.status).toBe(OrderStatus.New)
          expect(parent.filledQuantityAtoms).toBe('0')
          expect(parent.firstArrivedAt).toBeDefined()
          expect(children).toHaveLength(1)
          const stop = children[0]
          if (stop === undefined) throw new Error('Missing working recovery stop')
          expect(stop.status).toBe(OrderStatus.New)
          expect(stop.quantityAtoms).toBe(position.quantityAtoms)
          expect(stop.filledQuantityAtoms).toBe('0')
          expect(stop.firstArrivedAt).toBeDefined()
          protectionRestored = true
        }
      }
    }
    expect(protectionRestored, JSON.stringify(lastRecovery)).toBe(true)
    if (scenario === 'recovery-filled') expect(closeWindowReached, JSON.stringify(lastRecovery)).toBe(true)
    expect(yield* recovery.needsRebind, JSON.stringify(lastRecovery)).toBe(true)
    yield* concurrentRecovery.advance.pipe(Effect.provideService(OperationDeadlineClock, liveClock))
    expect(yield* concurrentRecovery.needsRebind).toBe(true)
    const observed = yield* readAuthority
    expect(observed).toMatchObject({
      maximum: Authority.Observe,
      effective: Authority.Observe,
      kill: KillState.Clear,
    })
    const repeated = yield* Effect.all([settle, settle], { concurrency: 2 })
    expect(repeated).toEqual([{ _tag: 'NotRequired' }, { _tag: 'NotRequired' }])
    const previous = yield* store.authorityGeneration.readResearchAuthorityGeneration(runtime.authorityGenerationHash)
    if (previous === undefined || config.execution.brokerIdentity === undefined)
      throw new Error('Missing prior research grant')
    const request = yield* Effect.fromResult(
      makeResearchCapitalActivationRequest({
        schemaVersion: 'bayn.research-execution-mandate.v1',
        grant: previous.grant,
        activation: {
          sourceRevision: config.build.sourceRevision,
          imageRepository: config.build.imageRepository,
          imageDigest: config.build.imageDigest,
        },
        strategy: {
          ...strategyRuntime.provenance.strategy,
          protocolHash: Result.getOrThrow(makeStrategyProtocolHashResult(strategyRuntime.provenance.strategy)),
        },
        broker: {
          environment: BrokerEnvironment.Sandbox,
          accountId,
          identityHash: config.execution.brokerIdentity.identityHash,
        },
        riskPolicyHash: previous.riskPolicyHash,
        limits: { maxOpenOrders: 0, maxPositions: 0 },
      }),
    )
    yield* reconcile
    const activated = yield* store.capitalGrantLifecycle.activateResearchCapitalGrant(
      researchCapitalGrantProof(request),
      observed.generationHash,
    )
    expect(activated.generationHash).not.toBe(runtime.authorityGenerationHash)
    yield* advanceBy(1)
    yield* store.authorityRestriction.restrictAuthority(
      'operator kill switch active',
      utcInstantFromEpochMillis(yield* Clock.currentTimeMillis),
    )
    const heldBefore = yield* readAuthority
    const held = yield* openGeneration(activated.generationHash, 'Mutation')
    const holds = yield* Effect.all([held.advance, held.advance], { concurrency: 2 })
    expect(holds.every((item) => item.observation.result === 'FAILURE')).toBe(true)
    expect(yield* readAuthority).toEqual(heldBefore)
    expect(yield* held.needsRebind).toBe(false)
    const final = yield* runtime.reconcile
    expect(final.report.metrics.accountingExact).toBe(true)
    expect(final.report.reconciliation.status).toBe(ReconciliationStatus.Exact)
    expect(final.riskContext.unknownMutationCount).toBe(0)
    expect(final.brokerState.positions).toHaveLength(0)
    const counts = yield* sql<
      Record<string, unknown>
    >`SELECT (SELECT count(*)::int FROM intents WHERE account_id=${accountId}) AS intents, (SELECT count(*)::int FROM fills WHERE account_id=${accountId}) AS fills, (SELECT count(*)::int FROM accounting_transactions WHERE account_id=${accountId}) AS transactions`
    const retainedIntents =
      yield* sql`SELECT i.intent_id,i.client_order_id,i.symbol,i.side,i.state,i.terminal_outcome,i.protection->>'_tag' AS protection,
      r.outcome,r.reason_codes,
      (SELECT jsonb_agg(jsonb_build_object('type',e.event_type,'denial',e.denial_reason,'routing',e.routing)
        ORDER BY e.sequence) FROM mutation_events e WHERE e.intent_id=i.intent_id) AS events
      FROM intents i LEFT JOIN risk_decisions r ON r.decision_id=i.risk_decision_id
      WHERE i.account_id=${accountId} ORDER BY i.created_at,i.intent_id`
    const rejected = retainedIntents.filter((row) => row['terminal_outcome'] === 'REJECTED')
    expect(new Set(rejected.map((row) => row['intent_id']))).toEqual(reconciliationConflicts)
    const brokerState = yield* broker.snapshot
    for (const row of rejected) {
      expect(row).toMatchObject({
        side: 'SELL',
        state: 'TERMINAL',
        protection: null,
        outcome: 'APPROVED',
      })
      expect(row['events']).toEqual([
        { type: 'SUBMIT_STARTED', denial: null, routing: null },
        { type: 'SUBMIT_DENIED', denial: SubmissionDenialReason.ReconciliationStoreError, routing: null },
      ])
      expect(brokerState.orders.some((order) => order.order.clientOrderId === row['client_order_id'])).toBe(false)
    }
    expect(counts, JSON.stringify(retainedIntents)).toEqual([
      scenario === 'recovery-filled'
        ? { intents: 3 + rejected.length, fills: 2, transactions: 2 }
        : { intents: 1, fills: 0, transactions: 0 },
    ])
    expect(
      retainedIntents
        .filter((row) => row['terminal_outcome'] !== 'REJECTED')
        .map((row) => [row['side'], row['state'], row['terminal_outcome'], row['protection'], row['outcome']]),
    ).toEqual(
      scenario === 'recovery-filled'
        ? [
            ['BUY', 'TERMINAL', 'CANCELED', 'Bracket', 'APPROVED'],
            ['SELL', 'TERMINAL', 'CANCELED', 'Oco', 'APPROVED'],
            ['SELL', 'TERMINAL', 'FILLED', null, 'APPROVED'],
          ]
        : [['BUY', 'TERMINAL', 'CANCELED', 'Bracket', 'APPROVED']],
    )
    expect(
      yield* sql`SELECT count(*)::int AS denied FROM mutation_events e JOIN intents i USING(intent_id)
      WHERE i.account_id=${accountId} AND e.event_type='SUBMIT_DENIED'`,
    ).toEqual([{ denied: rejected.length }])
    expect(final.brokerState.account.cashMicros).toBe((yield* broker.snapshot).ledger.cashMicros)
    return { _tag: 'Recovery' as const }
  })

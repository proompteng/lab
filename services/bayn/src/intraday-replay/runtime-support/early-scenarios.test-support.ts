import { expect } from 'bun:test'
import { Clock, Effect, Option, Result } from 'effect'

import { OrderSide } from '../../broker/alpaca/model'
import { BrokerEnvironment } from '../../broker/identity'
import { MutationOperation } from '../../broker/alpaca-mutations/model'
import { CycleTerminalReason } from '../../cycle/model'
import { DecisionReadinessReason } from '../../cycle/runner/readiness'
import { CycleStore } from '../../cycle/store/model'
import { AuthorityRestrictionStore } from '../../db/execution-store/contract'
import { Authority, KillState, ReconciliationStatus } from '../../execution/contracts'
import { BlockedCycleIntentStore, BlockedCycleIntentStoreError } from '../../execution/intents/blocked-cycle'
import { makeExecutionRiskPolicy } from '../../execution/risk-policy'
import { SubmissionDenialReason } from '../../execution/submission-denial'
import { canonicalHashV1Result } from '../../hash'
import { JevClient } from '../../jev/client'
import { terminalizeBlockedExecutionCycle } from '../../observe-composition/execution-cycle'
import { currentUtcInstant } from '../../time'
import type { RuntimeScenarioContext } from './harness.test-support'

export const runEarlyRuntimeScenario = (ctx: RuntimeScenarioContext) =>
  Effect.gen(function* () {
    const {
      flags: { scenario, momentum, untouchedExpiry, latencyStress, pureEtfBootstrap },
      prepared: { protocol, eligibleEntrySymbols, reentryAtMs, closeAtMs, accountId, shared },
      sql,
      initialMs,
      advanceMarketTo,
      provider,
      timing,
      broker,
      mutations,
      createRuntime,
      runtime,
      expectConsumedEntryWindowWait,
      expectNoUnusedEntryExpiry,
    } = ctx

    if (pureEtfBootstrap) {
      const generation = yield* runtime.store.authorityGeneration.readResearchAuthorityGeneration(
        runtime.authorityGenerationHash,
      )
      const policy = Result.getOrThrow(
        makeExecutionRiskPolicy(accountId, protocol.universe, BrokerEnvironment.Sandbox, true),
      )
      expect(generation?.riskPolicyHash).toBe(Result.getOrThrow(canonicalHashV1Result(policy)))
      return { _tag: 'PureEtfSandbox' as const }
    }

    if (latencyStress) {
      const advances = []
      for (let attempt = 0; attempt < 6; attempt++) {
        yield* advanceMarketTo((yield* Clock.currentTimeMillis) + 1_000)
        advances.push(yield* runtime.advance)
        const releases = yield* runtime.decisionLatencyEvidence
        if (releases.receipts.length + releases.observationReceipts.length > 0) break
      }
      const passes = advances.map((advance) => advance.observation)
      const evidence = yield* runtime.decisionLatencyEvidence
      expect(evidence.admittedBatchCount, JSON.stringify(passes)).toBe(momentum ? 0 : 1)
      expect(evidence.admittedObservationCount).toBe(momentum ? 1 : 0)
      expect(evidence.unreleasedObservationHashes).toEqual([])
      expect(evidence.unreleasedBatchIds).toEqual([])
      expect(evidence.receipts).toHaveLength(momentum ? 0 : 1)
      const receipt = momentum ? evidence.observationReceipts[0] : evidence.receipts[0]
      if (receipt === undefined) throw new Error('Missing native batch release receipt')
      const delay = Date.parse(receipt.releasedAt) - Date.parse(receipt.commandIssuedAt)
      expect(delay).toBeGreaterThanOrEqual(scenario === 'latency-stress-expired' ? 15_000 : 1_000)
      expect(shared.measuredCalls.filter((call) => call.stage === 'CHART')).toHaveLength(
        momentum ? 0 : eligibleEntrySymbols.length,
      )
      expect(shared.measuredCalls.filter((call) => call.stage === 'JEV')).toHaveLength(
        momentum ? 0 : eligibleEntrySymbols.length,
      )
      expect(shared.measuredCalls.every((call) => call.outcome.status === 'RECEIVED')).toBe(true)
      const state = yield* broker.snapshot
      if (scenario === 'latency-stress-expired') {
        expect(state.orders).toEqual([])
        expect(state.fills).toEqual([])
        expect(yield* sql`SELECT count(*)::int AS count FROM intents`).toEqual([{ count: 0 }])
        expect(
          passes.some(
            (pass) =>
              pass.result === 'SUCCESS' &&
              pass.readiness?.reason ===
                (momentum ? DecisionReadinessReason.NoEligibleCandidate : DecisionReadinessReason.InferenceExpired),
          ),
        ).toBe(true)
        if (!momentum) {
          const expired = advances.find(
            (advance) =>
              advance.observation.result === 'SUCCESS' &&
              advance.observation.readiness?.reason === DecisionReadinessReason.InferenceExpired,
          )
          expect(expired?.nextDelayMs).toBe(1)
        }
      } else {
        expect(state.orders.length, JSON.stringify(passes)).toBeGreaterThan(0)
        expect(state.fills.some((fill) => fill.side === OrderSide.Buy)).toBe(true)
      }
      yield* advanceMarketTo((yield* Clock.currentTimeMillis) + 1)
      expect((yield* runtime.reconcile).report.reconciliation.status).toBe(ReconciliationStatus.Exact)
      return { _tag: 'LatencyStress' as const }
    }

    if (scenario === 'entry-lease-expires-during-bind' || scenario === 'entry-lease-expires-at-commit') {
      yield* sql`CREATE FUNCTION expire_fixture_admission() RETURNS trigger LANGUAGE plpgsql AS $function$
        BEGIN
          UPDATE simulated_execution_clocks SET observed_at = (
            SELECT LEAST(submission_cutoff_at,GREATEST(created_at,submission_open_at)+interval '1 minute')
            FROM autonomous_cycles WHERE cycle_id=NEW.cycle_id
          ) WHERE account_id=(SELECT account_id FROM autonomous_cycles WHERE cycle_id=NEW.cycle_id);
          RETURN NEW;
        END
        $function$`
      if (scenario === 'entry-lease-expires-during-bind')
        yield* sql`CREATE TRIGGER expire_fixture_admission AFTER INSERT ON autonomous_cycle_shadow_decisions
          FOR EACH ROW EXECUTE FUNCTION expire_fixture_admission()`
      else
        yield* sql`CREATE TRIGGER zz_expire_fixture_admission BEFORE UPDATE ON autonomous_cycles
          FOR EACH ROW WHEN (OLD.decision_hash IS NULL AND NEW.decision_hash IS NOT NULL)
          EXECUTE FUNCTION expire_fixture_admission()`
    }
    if (scenario.startsWith('entry-lease-')) {
      yield* advanceMarketTo(initialMs + 30_000)
      yield* runtime.advance
      expect(yield* sql`SELECT decision_hash IS NULL AS unbound FROM autonomous_cycles`).toEqual([{ unbound: true }])
      yield* advanceMarketTo(initialMs + 60_000)
      const advanced = yield* runtime.advance
      if (scenario === 'entry-lease-expires-at-commit')
        expect(advanced.observation).toMatchObject({
          result: 'SUCCESS',
          outcome: 'RECOVERED',
          recoveryAction: 'WAITING',
          readiness: {
            reason: DecisionReadinessReason.ExecutionRiskExpired,
            riskClockRejection: { violation: 'EXPIRED' },
          },
        })
      else expect(advanced.observation.result).toBe('FAILURE')
      expect((yield* broker.snapshot).orders).toEqual([])
      expect((yield* broker.snapshot).fills).toEqual([])
      expect(yield* sql`SELECT decision_hash IS NULL AS unbound FROM autonomous_cycles`).toEqual([{ unbound: true }])
      expect(
        yield* sql`SELECT (SELECT count(*)::int FROM autonomous_cycle_shadow_decisions) AS decisions,
        (SELECT count(*)::int FROM intents) AS intents,
        ((SELECT count(*)::int FROM streaming_snapshot_references)+(SELECT count(*)::int FROM simulated_snapshot_references)) AS references,
        (SELECT count(*)::int FROM intraday_candidate_observations o JOIN simulated_snapshot_references s
          ON o.manifest_snapshot_id=s.snapshot_id AND o.payload #>> '{manifest,contentHash}'=s.content_hash
          WHERE s.manifest=candidate_manifest(o.payload)) AS observed`,
      ).toEqual([{ decisions: 0, intents: 0, references: 1, observed: 1 }])
      return { _tag: 'Coverage' as const }
    }

    if (untouchedExpiry) {
      for (let attempt = 0; attempt < 20 && !shared.expiredApprovedIntent; attempt++) {
        yield* advanceMarketTo((yield* Clock.currentTimeMillis) + 1000)
        yield* runtime.advance
      }
      expect(shared.expiredApprovedIntent).toBe(true)
      const before = yield* sql`SELECT state FROM intents`
      expect(before).toEqual([{ state: 'APPROVED' }])
      expect(yield* sql`SELECT count(*)::integer AS count FROM mutation_events`).toEqual([{ count: 0 }])
      const readAuthority = runtime.store.authorityGeneration.readAuthorityState
      if (readAuthority === undefined) throw new Error('Missing expiry authority reader')
      expect(yield* readAuthority).toMatchObject({ effective: Authority.Observe, kill: KillState.Active })
      yield* advanceMarketTo((yield* Clock.currentTimeMillis) + 11_000)
      if (scenario === 'approved-expiry-manual-hold') {
        yield* runtime.store.authorityRestriction.restrictAuthority(
          'operator expiry fixture hold',
          yield* currentUtcInstant,
        )
      }
      const heldAuthority = yield* readAuthority
      const cycleStore = runtime.cycleStore
      const rows = yield* sql<{ cycle_id: string }>`SELECT cycle_id FROM autonomous_cycles`
      const cycleId = rows[0]?.cycle_id
      if (cycleId === undefined) throw new Error('Missing bound expiry cycle')
      const cycle = Option.getOrThrow(yield* cycleStore.read(cycleId))
      const blocked = yield* BlockedCycleIntentStore
      const observedAt = yield* currentUtcInstant
      const finalizeWith = (blockedStore: typeof blocked) =>
        terminalizeBlockedExecutionCycle(
          cycle,
          { _tag: 'Block', reason: CycleTerminalReason.Risk, observedAt },
          runtime.authorityGenerationHash,
          blockedStore,
        ).pipe(
          Effect.provideService(CycleStore, cycleStore),
          Effect.provideService(AuthorityRestrictionStore, runtime.store.authorityRestriction),
        )
      const retainedState = Effect.all({
        intents: sql`SELECT * FROM intents ORDER BY intent_id`,
        cycles: sql`SELECT * FROM autonomous_cycles ORDER BY cycle_id`,
        authority: readAuthority,
        mutations: sql`SELECT * FROM mutation_events ORDER BY event_id`,
        orders: sql`SELECT * FROM orders`,
        fills: sql`SELECT * FROM fills`,
      })
      if (scenario === 'approved-expiry-rollback') {
        const beforeFinalization = yield* retainedState
        const failed = yield* finalizeWith({
          ...blocked,
          terminalizeUntouchedApproved: (input) =>
            blocked.terminalizeUntouchedApproved(input).pipe(
              Effect.andThen(
                Effect.fail(
                  new BlockedCycleIntentStoreError({
                    failure: 'query',
                    message: 'synthetic post-terminalization failure',
                  }),
                ),
              ),
            ),
        }).pipe(Effect.result)
        expect(Result.isFailure(failed)).toBe(true)
        expect(yield* retainedState).toEqual(beforeFinalization)
      }
      const finalize = finalizeWith(blocked)
      expect(yield* finalize).toMatchObject({ outcome: 'RECOVERED', action: 'BLOCKED' })
      const settled = yield* retainedState
      expect(yield* finalize).toMatchObject({ outcome: 'RECOVERED', action: 'BLOCKED' })
      expect(yield* retainedState).toEqual(settled)
      expect(yield* readAuthority).toEqual(heldAuthority)
      expect(yield* sql`SELECT state, terminal_outcome FROM intents`).toEqual([
        { state: 'TERMINAL', terminal_outcome: 'EXPIRED' },
      ])
      expect(yield* sql`SELECT state, terminal_reason FROM autonomous_cycles`).toEqual([
        { state: 'BLOCKED', terminal_reason: CycleTerminalReason.Risk },
      ])
      expect(yield* Clock.currentTimeMillis).toBeLessThan(closeAtMs)
      expect(
        yield* sql`SELECT (SELECT count(*)::integer FROM mutation_events) AS mutations, (SELECT count(*)::integer FROM orders) AS orders, (SELECT count(*)::integer FROM fills) AS fills`,
      ).toEqual([{ mutations: 0, orders: 0, fills: 0 }])
      expect((yield* broker.snapshot).orders).toEqual([])
      return { _tag: 'Coverage' as const }
    }

    if (scenario === 'measured-bootstrap-delay') {
      const restarted = yield* createRuntime
      expect(restarted.authorityGenerationHash).toBe(runtime.authorityGenerationHash)
      expect(yield* sql`SELECT maximum, effective, kill_state FROM authority_state WHERE singleton`).toEqual([
        { maximum: 'PAPER', effective: 'PAPER', kill_state: 'CLEAR' },
      ])
      expect(
        yield* sql`SELECT status, reconciled_at <= execution_account_now(${accountId}) AS observed
          FROM reconciliations ORDER BY reconciled_at DESC LIMIT 1`,
      ).toEqual([{ status: 'EXACT', observed: true }])
      expect((yield* broker.snapshot).orders).toEqual([])
      expect(shared.measuredCalls).toEqual([])
      return { _tag: 'Coverage' as const }
    }

    if (scenario === 'closed-calendar') {
      yield* advanceMarketTo((yield* Clock.currentTimeMillis) + 1)
      const pass = yield* runtime.advance
      expect(pass.observation).toMatchObject({ result: 'SUCCESS', outcome: 'WINDOW_CLOSED' })
      expect((yield* broker.snapshot).orders).toEqual([])
      expect(yield* sql`SELECT cycle_id FROM autonomous_cycles`).toEqual([])
      expect(yield* sql`SELECT count(*)::int AS count FROM jev_evaluation_requests`).toEqual([{ count: 0 }])
      return { _tag: 'Coverage' as const }
    }

    if (scenario === 'reconciliation-idle-recovery') {
      const readAuthority = runtime.store.authorityGeneration.readAuthorityState
      if (readAuthority === undefined) throw new Error('Missing replay authority reader')
      expect(yield* sql`SELECT count(*)::int AS cycles FROM autonomous_cycles`).toEqual([{ cycles: 0 }])
      yield* advanceMarketTo((yield* Clock.currentTimeMillis) + 1)
      yield* runtime.store.authorityRestriction.restrictAuthority(
        `reconciliation discrepancy ${Result.getOrThrow(canonicalHashV1Result({ transient: true }))}`,
        yield* currentUtcInstant,
      )
      yield* advanceMarketTo(initialMs + 1000)
      const restarted = yield* createRuntime
      for (let attempt = 0; attempt < 5; attempt++) {
        yield* restarted.advance
        if ((yield* readAuthority).effective === Authority.Execution) break
        yield* advanceMarketTo((yield* Clock.currentTimeMillis) + 1000)
      }
      const recovered = yield* readAuthority
      expect(recovered).toMatchObject({
        maximum: Authority.Execution,
        effective: Authority.Execution,
        kill: KillState.Clear,
      })
      expect(recovered.generationHash).not.toBe(runtime.authorityGenerationHash)
      expect((yield* broker.snapshot).fills.map((fill) => fill.side)).toEqual([OrderSide.Buy])
      expect(yield* sql`SELECT state, decision_hash IS NOT NULL AS bound FROM autonomous_cycles`).toEqual([
        { state: 'ACTIVE', bound: true },
      ])
      expect(yield* sql`SELECT DISTINCT authority_generation_hash FROM intents`).toEqual([
        { authority_generation_hash: recovered.generationHash },
      ])
      yield* advanceMarketTo((yield* Clock.currentTimeMillis) + 1000)
      expect((yield* restarted.reconcile).report.reconciliation.status).toBe(ReconciliationStatus.Exact)
      return { _tag: 'IdleRecovery' as const }
    }

    if (scenario === 'operator-held-replay' || scenario === 'operator-after-system-replay') {
      yield* advanceMarketTo((yield* Clock.currentTimeMillis) + 1)
      if (scenario === 'operator-after-system-replay') {
        yield* runtime.store.authorityRestriction.restrictAuthority(
          `reconciliation discrepancy ${Result.getOrThrow(canonicalHashV1Result({ transient: true }))}`,
          yield* currentUtcInstant,
        )
        yield* advanceMarketTo((yield* Clock.currentTimeMillis) + 1000)
      }
      yield* runtime.store.authorityRestriction.restrictAuthority('operator hold fixture', yield* currentUtcInstant)
      expect(yield* sql`SELECT reason FROM authority_state`).toEqual([{ reason: 'operator hold fixture' }])
      yield* advanceMarketTo((yield* Clock.currentTimeMillis) + 1000)
      const restarted = yield* createRuntime
      for (let attempt = 0; attempt < 3; attempt++) {
        yield* advanceMarketTo((yield* Clock.currentTimeMillis) + 1000)
        expect((yield* restarted.advance).observation.result).toBe('FAILURE')
      }
      expect((yield* broker.snapshot).orders).toHaveLength(0)
      expect(yield* sql`SELECT count(*)::int AS calls FROM jev_evaluation_requests`).toEqual([{ calls: 0 }])
      expect(yield* sql`SELECT generation_hash, effective, kill_state, reason FROM authority_state`).toEqual([
        {
          generation_hash: runtime.authorityGenerationHash,
          effective: 'OBSERVE',
          kill_state: 'ACTIVE',
          reason: 'operator hold fixture',
        },
      ])
      return { _tag: 'OperatorHeld' as const }
    }

    if (scenario === 'measured-submit-expired-reentry') {
      yield* advanceMarketTo((yield* Clock.currentTimeMillis) + 1)
      const readAuthority = runtime.store.authorityGeneration.readAuthorityState
      if (readAuthority === undefined) throw new Error('Missing replay authority reader')
      for (let attempt = 0; attempt < 20; attempt++) {
        const advanced = yield* runtime.advance
        const authority = yield* readAuthority
        expect(authority.effective).toBe(Authority.Execution)
        if (
          shared.expiredStartedSubmit &&
          ((advanced.result?.outcome === 'RECOVERED' && advanced.result.action === 'BLOCKED') ||
            (advanced.result?.outcome === 'ALREADY_TERMINAL' && advanced.result.cycle.state === 'BLOCKED'))
        )
          break
        yield* advanceMarketTo((yield* Clock.currentTimeMillis) + 1000)
      }
      expect(shared.expiredStartedSubmit).toBe(true)
      expect((yield* broker.snapshot).orders).toHaveLength(0)
      expect(
        yield* sql`SELECT event_type, denial_reason FROM mutation_events WHERE event_type = 'SUBMIT_DENIED'`,
      ).toEqual([{ event_type: 'SUBMIT_DENIED', denial_reason: SubmissionDenialReason.ExpiredRiskDecision }])
      const [denial] = yield* sql<{
        intent_id: string
        event_id: string
      }>`SELECT intent_id,event_id FROM mutation_events WHERE event_type='SUBMIT_DENIED'`
      if (denial === undefined) throw new Error('Missing durable submit denial')
      const retainedDenial = yield* mutations.latest(denial.intent_id, MutationOperation.Submit)
      if (retainedDenial === undefined) throw new Error('Missing decoded submit denial')
      expect(retainedDenial).toMatchObject({
        eventId: denial.event_id,
        denialReason: SubmissionDenialReason.ExpiredRiskDecision,
      })
      const replayedDenial = yield* mutations.submitDenied(
        denial.intent_id,
        retainedDenial.requestHash,
        retainedDenial.occurredAt,
        SubmissionDenialReason.ExpiredRiskDecision,
      )
      expect(replayedDenial).toEqual(retainedDenial)
      const conflictingDenial = yield* mutations
        .submitDenied(
          denial.intent_id,
          replayedDenial.requestHash,
          replayedDenial.occurredAt,
          SubmissionDenialReason.ExecutionWindowExpired,
        )
        .pipe(Effect.result)
      expect(Result.isFailure(conflictingDenial)).toBe(true)
      expect(yield* mutations.latest(denial.intent_id, MutationOperation.Submit)).toEqual(retainedDenial)
      const recovered = yield* readAuthority
      expect(recovered).toMatchObject({
        maximum: Authority.Execution,
        effective: Authority.Execution,
        kill: KillState.Clear,
      })
      expect(recovered.generationHash).toBe(runtime.authorityGenerationHash)
      expect((yield* runtime.reconcile).report.reconciliation.status).toBe(ReconciliationStatus.Exact)
      const restarted = yield* createRuntime.pipe(Effect.provideService(JevClient, timing?.clients.jev ?? provider))
      expect(restarted.authorityGenerationHash).toBe(recovered.generationHash)
      if (timing === undefined) throw new Error('Missing measured timing')
      yield* expectConsumedEntryWindowWait(restarted.advance, 'BLOCKED')
      yield* advanceMarketTo(reentryAtMs)
      for (let attempt = 0; attempt < 8; attempt++) {
        yield* restarted.advance
        if ((yield* broker.snapshot).fills.length > 0) break
        yield* advanceMarketTo((yield* Clock.currentTimeMillis) + 1000)
      }
      expect((yield* broker.snapshot).fills.map((fill) => fill.side)).toEqual([OrderSide.Buy])
      expect(shared.measuredCalls.filter((call) => call.stage === 'CHART')).toHaveLength(
        eligibleEntrySymbols.length * 2,
      )
      expect(shared.measuredCalls.filter((call) => call.stage === 'JEV')).toHaveLength(eligibleEntrySymbols.length * 2)
      expect(
        yield* sql`SELECT state, count(*)::int AS count FROM autonomous_cycles GROUP BY state ORDER BY state`,
      ).toEqual([
        { state: 'ACTIVE', count: 1 },
        { state: 'BLOCKED', count: 1 },
      ])
      expect(
        yield* sql`SELECT c.state, c.decision_hash IS NOT NULL AS bound FROM autonomous_cycles c
          JOIN intents i ON i.cycle_id=c.cycle_id WHERE i.intent_id=${denial.intent_id}`,
      ).toEqual([{ state: 'BLOCKED', bound: true }])
      yield* expectNoUnusedEntryExpiry
      return { _tag: 'ExpiredSubmitRecovered' as const }
    }

    return undefined
  })

import { expect } from 'bun:test'
import { Clock, Effect, Ref, Result } from 'effect'
import { HttpClient, HttpClientResponse } from 'effect/http'
import { TestClock } from 'effect/testing'

import { decodeFeeActivityWitness, pendingCashFees } from '../../broker/alpaca/activity-fees'
import { OrderStatus, type Order as BrokerOrder } from '../../broker/alpaca/model'
import { observedBrokerSnapshotFixture } from '../../broker/alpaca/observed-snapshot.fixture'
import { makeBrokerObservationBudget } from '../../broker/alpaca/poll-budget'
import { orderObservation } from '../../broker/observations'
import { BrokerObservationClaimStatus, makeBrokerObservationStore } from '../../db/broker-observations'
import {
  readCurrentProtectionClose,
  readProtectionReleaseBasis,
  readProtectionReleaseReference,
  recordProtectionReleaseProof,
  withCurrentProtectionReleaseProof,
} from '../../db/protection-release'
import { verifyBrokerStateVersion } from '../../db/reconciliation'
import { advanceExecutionOnce } from '../../execution/advance'
import { KillState } from '../../execution/contracts'
import { protectionReleaseCommitDeadlineAt } from '../../execution/protection-close-basis'
import { readProtectionRelease } from '../../execution/protection-release'
import { canonicalHashV1Result } from '../../hash'
import { valkeyFixture } from '../../testing/valkey-fixture'
import { currentUtcInstant, utcDateFromEpochMillis } from '../../time'
import type { RuntimeScenarioContext } from './harness.test-support'

export const verifyProtectionReleaseProofStep = (ctx: RuntimeScenarioContext, cycleId: string, attempt: number) =>
  Effect.gen(function* () {
    const {
      flags: {
        mode,
        protectionCaptureExpiry,
        protectionCaptureRace,
        useProtectionProof,
        protectionAdmissionRace,
        protectionTransmissionRace,
        protectionDenied,
        protectionProofScenario,
      },
      prepared: { accountId, config, shared },
      sql,
      advanceMarketTo,
      broker,
      injectProtectionTransmissionRace,
      raceCapture,
      runtime,
    } = ctx

    const pending = yield* readProtectionReleaseBasis(accountId, cycleId)
    if (pending === undefined) return 'not-ready' as const

    const observationStore = makeBrokerObservationStore(sql, accountId, 'a'.repeat(40), 60_000, valkeyFixture().cache)
    yield* observationStore.activate(0)
    const ordinary = yield* observationStore.begin('original-poll', 0)
    if (ordinary.status !== BrokerObservationClaimStatus.Reserved) throw new Error('Expected initial capture')
    const publishedAtMs = Date.parse(ordinary.ticket.startedAt)
    const ordinaryDueAtMs = publishedAtMs + 30_000
    const liveClock = yield* TestClock.withLive(Clock.clockWith(Effect.succeed))
    const allowance = yield* Effect.gen(function* () {
      const budget = yield* makeBrokerObservationBudget
      const http = HttpClient.make((request) =>
        Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            new Response('{}', {
              headers: {
                'x-ratelimit-limit': '200',
                'x-ratelimit-remaining': '198',
                'x-ratelimit-reset': String(Math.floor(publishedAtMs / 1_000)),
              },
            }),
          ),
        ),
      )
      yield* budget.beginCapture
      yield* budget.decorate(http).get('https://paper-api.alpaca.markets/v2/account')
      return yield* budget.protectionReadAllowance
    }).pipe(Effect.provideService(Clock.Clock, liveClock))
    expect(allowance).toBeDefined()
    expect(allowance?.requestCostMs).toBe(300)
    const brokerSnapshot = observedBrokerSnapshotFixture(accountId, ordinary.ticket.startedAt)
    const bookingDate = utcDateFromEpochMillis(publishedAtMs - 2 * 86_400_000)
    const cashFeeWitnesses = ['-0.02', '-0.03'].map((netAmount) =>
      Result.getOrThrow(
        decodeFeeActivityWitness({
          activity_type: 'FEE',
          ref_id: `cash-fee-${netAmount}`,
          status: 'executed',
          currency: 'USD',
          net_amount: netAmount,
          details: { system_date: bookingDate },
        }),
      ),
    )
    const pendingCashFeeCount = pendingCashFees(
      new Map(cashFeeWitnesses.map(({ key }) => [key, 1])),
      brokerSnapshot.snapshot.history.fees,
      ordinary.ticket.startedAt,
    )
    if (pendingCashFeeCount !== 2) throw new Error('Expected two unresolved cash fee witnesses')
    expect(
      yield* observationStore
        .publish(ordinary.ticket, { ...brokerSnapshot, pendingCashFeeCount }, ordinaryDueAtMs, allowance)
        .pipe(Effect.provideService(Clock.Clock, liveClock)),
    ).toBeDefined()
    if (mode === 'partial-exit-reentry-protection-proof') {
      // The cancellation notification reaches the event store ahead of the expedited read.
      const group = yield* broker.read.orderByClientId(pending.protectionIntent.clientOrderId)
      const canceled = [group.value, ...(group.value.legs ?? [])].find(
        (order) => order.brokerOrderId === pending.command.brokerOrderId,
      )
      if (canceled?.status !== OrderStatus.Canceled) throw new Error('Expected the canceled protection order')
      const event = Result.getOrThrow(orderObservation(canceled, group.evidence, pending.command.intentId))
      if (event._tag !== 'Order') throw new Error('Expected order event')
      yield* runtime.store.events.ingest(event)
    }
    const basis = yield* readProtectionReleaseBasis(accountId, cycleId)
    if (basis === undefined) throw new Error('Expected an exact cancellation basis')
    if (mode === 'partial-exit-reentry-protection-proof')
      expect(basis.frontier.observationQuotaGeneration).toBeDefined()
    const claims = yield* Effect.all(
      ['first-proof', 'duplicate-proof'].map((id) =>
        observationStore.reserveProtectionRead(basis.command, id, 1_800, basis.retainedIntents.length),
      ),
      { concurrency: 2 },
    )
    const winner = claims.findIndex((value) => value !== undefined)
    expect(claims.filter((value) => value !== undefined)).toEqual([ordinaryDueAtMs + 1_200])
    const blocked = yield* observationStore.begin('too-early', 0)
    expect(blocked.status).toBe(BrokerObservationClaimStatus.QuotaWait)
    expect(blocked.nextPollNotBeforeMs).toBe(ordinaryDueAtMs + 1_200)
    if (protectionProofScenario) yield* advanceMarketTo((yield* Clock.currentTimeMillis) + 474)
    const proof = yield* readProtectionRelease(broker.read, basis, 5_000)
    expect(proof._tag).toBe('VerifiedProtectionRelease')
    if (proof._tag !== 'VerifiedProtectionRelease') throw new Error(proof.reason)
    const winnerId = winner === 0 ? 'first-proof' : 'duplicate-proof'
    const providerBackoffAtMs = ordinaryDueAtMs + 5_000
    yield* observationStore.settleProtectionRead(winnerId, providerBackoffAtMs)
    expect(yield* observationStore.begin('still-too-early', 0)).toEqual({
      status: BrokerObservationClaimStatus.QuotaWait,
      nextPollNotBeforeMs: providerBackoffAtMs,
    })
    expect(yield* readProtectionReleaseReference(accountId, cycleId, winnerId)).toBeUndefined()
    expect(yield* recordProtectionReleaseProof(basis, proof, 5_000, 'unknown-claim')).toBeUndefined()
    const proofId = yield* recordProtectionReleaseProof(basis, proof, 5_000, winnerId)
    expect(proofId).toMatch(/^[a-f0-9]{64}$/)
    if (proofId === undefined) throw new Error('Expected a durable release proof')
    const scope = { proofId, accountId, cycleId: basis.trigger.cycleId }
    const readProof = withCurrentProtectionReleaseProof(scope, 5_000, (stored) => Effect.succeed(stored.readback))
    expect(yield* readProof).toEqual(proof)
    expect(yield* readProtectionReleaseReference(accountId, cycleId, winnerId)).toEqual({
      proofId,
      cycleId,
      checkedAt: proof.checkedAt,
    })
    expect(yield* readProtectionReleaseReference(accountId, 'f'.repeat(64), winnerId)).toBeUndefined()
    expect(yield* recordProtectionReleaseProof(basis, proof, 5_000, winnerId)).toBe(proofId)
    expect(
      yield* sql`SELECT count(*)::int AS count FROM protection_release_proofs WHERE proof_id = ${proofId}`,
    ).toEqual([{ count: 1 }])
    if (protectionProofScenario) {
      const release = { proofId, cycleId, checkedAt: proof.checkedAt }
      expect((yield* readCurrentProtectionClose(release, accountId, 5_000))?.protectionClose.proofId).toBe(proofId)
      if (protectionTransmissionRace) yield* Ref.set(injectProtectionTransmissionRace, true)
      if (protectionCaptureRace)
        yield* Ref.set(
          raceCapture,
          Effect.gen(function* () {
            yield* sql`UPDATE broker_observations SET next_poll_not_before = date_trunc('milliseconds', clock_timestamp())
              WHERE account_id = ${accountId}`
            const capture = yield* observationStore.begin('competing-capture', 0)
            expect(capture.status).toBe(BrokerObservationClaimStatus.QuotaWait)
            if (protectionCaptureExpiry) {
              const deadline = protectionReleaseCommitDeadlineAt(basis.trigger, proof.checkedAt)
              if (deadline === undefined) throw new Error('Expected valid protection release commit deadline')
              yield* advanceMarketTo(Date.parse(deadline))
              const expired = yield* observationStore.begin('capture-after-expiry', 0)
              expect(expired.status).toBe(BrokerObservationClaimStatus.Reserved)
            }
          }).pipe(Effect.orDie),
        )
      const accelerated = yield* advanceExecutionOnce(
        {
          controllerKey: Result.getOrThrow(canonicalHashV1Result({ accountId })),
          epoch: 1,
          sequence: attempt,
          issuedAt: yield* currentUtcInstant,
          sourceRevision: config.build.sourceRevision,
          protectionRelease: release,
        },
        { advance: runtime.advance, nextDelayMs: 1000 },
      )
      const [admitted] = yield* sql<{
        proof_id: string
        start_count: number
        latency_ms: number
        latest_reconciliation: string
        physical_identity_count: number
        denied_count: number
        qualification_count: number
      }>`
        SELECT c.document#>>'{document,plannerInput,protectionClose,proofId}' AS proof_id,
          count(*) FILTER (WHERE m.event_type = 'SUBMIT_STARTED')::int AS start_count,
          max(EXTRACT(EPOCH FROM m.occurred_at - ${basis.trigger.observedAt}::timestamptz) * 1000)
            FILTER (WHERE m.event_type = 'SUBMIT_STARTED')::float8 AS latency_ms,
          (SELECT reconciliation_id FROM reconciliations WHERE account_id = ${accountId}
            ORDER BY reconciled_at DESC, reconciliation_id COLLATE "C" DESC LIMIT 1) AS latest_reconciliation,
          count(distinct m.broker_order_id) FILTER (WHERE m.event_type = 'SUBMIT_ACCEPTED')::int AS physical_identity_count,
          count(*) FILTER (WHERE m.event_type = 'SUBMIT_DENIED')::int AS denied_count,
          count(a.event_id)::int AS qualification_count
        FROM autonomous_cycle_paper_closures c
        JOIN mutation_events m ON m.intent_id = c.document #>> '{document,orderedIntentIds,0}'
        LEFT JOIN execution_decision_admissions a ON a.event_id = m.event_id
          AND a.decision_id = c.document #>> '{document,contentHash}'
        WHERE c.cycle_id = ${cycleId} GROUP BY c.document
      `
      if (protectionAdmissionRace) {
        expect(shared.protectedCloseRollbackVerified).toBe(true)
        expect(admitted?.proof_id ?? null).toBeNull()
        expect(
          yield* sql`SELECT system_evidence_source_committed(xmin) AS committed
          FROM protection_release_close_plans WHERE proof_id = ${proofId}`,
        ).toEqual([{ committed: true }])
      } else {
        expect(admitted, JSON.stringify(accelerated.observation)).toMatchObject({
          proof_id: proofId,
          start_count: 1,
          physical_identity_count: protectionDenied ? 0 : 1,
          denied_count: protectionDenied ? 1 : 0,
          qualification_count: 1,
          latest_reconciliation: basis.trigger.evidence.portfolio.brokerState.reconciliation.reconciliationId,
        })
        expect(admitted?.latency_ms).toBeLessThanOrEqual(5_311)
        if (useProtectionProof) {
          expect(admitted?.latency_ms).toBeGreaterThanOrEqual(474)
          yield* Effect.logInfo('Native protection timing with modeled broker wait').pipe(
            Effect.annotateLogs({ triggerToDurableAdmissionMs: admitted?.latency_ms ?? -1 }),
          )
        }
      }
      expect(yield* readProof).toBeUndefined()
      if (protectionCaptureRace) {
        const capture = yield* observationStore.begin('capture-after-submit', 0)
        expect(capture.status).toBe(BrokerObservationClaimStatus.Reserved)
      }
      if (protectionCaptureExpiry) return 'return-lifecycle' as const
      if (protectionTransmissionRace) {
        expect((yield* runtime.store.authorityGeneration.readAuthorityState).kill).toBe(KillState.Clear)
      }
    } else {
      yield* sql`INSERT INTO broker_source_events (account_id,event_id,source_revision,received_at,event_kind)
        VALUES (${accountId}, ${'c'.repeat(64)}, ${'a'.repeat(40)}, ${proof.checkedAt}::timestamptz,'LEGACY_RECEIPT')`
      expect(yield* readProof).toBeUndefined()
      expect(yield* recordProtectionReleaseProof(basis, proof, 5_000, winnerId)).toBeUndefined()
    }

    const readGroup = broker.read.orderByClientId(basis.protectionIntent.clientOrderId)
    const changedGroup = (change: (order: BrokerOrder) => BrokerOrder) => ({
      ...broker.read,
      orderByClientId: () => readGroup.pipe(Effect.map(({ evidence, value }) => ({ evidence, value: change(value) }))),
    })
    for (const alternative of [
      changedGroup((value) => ({ ...value, status: OrderStatus.PendingCancel })),
      changedGroup((value) => ({ ...value, filledQuantityAtoms: '1' })),
      changedGroup((value) => ({ ...value, replacedBy: value.brokerOrderId })),
    ]) {
      expect(yield* readProtectionRelease(alternative, basis, 5_000)).toMatchObject({ _tag: 'Unproven' })
    }
    expect(
      yield* readProtectionRelease(
        {
          ...broker.read,
          positions: Effect.succeed({ ...proof.positions, value: [] }),
        },
        basis,
        5_000,
      ),
    ).toEqual({ _tag: 'Unproven', reason: 'changed-account' })
    expect(
      yield* readProtectionRelease(
        {
          ...broker.read,
          account: Effect.succeed({ ...proof.account, value: { ...proof.account.value, cashMicros: '0' } }),
        },
        basis,
        5_000,
      ),
    ).toEqual({ _tag: 'Unproven', reason: 'changed-account' })

    const reconciled = basis.trigger.evidence.portfolio.brokerState.reconciliation
    const [authority] = yield* sql<{
      version: number
    }>`SELECT version::integer AS version FROM authority_state WHERE singleton`
    if (authority === undefined) throw new Error('Expected an active authority')
    const version = {
      reconciliationId: reconciled.reconciliationId,
      reconciledAt: reconciled.reconciledAt,
      authorityGenerationHash: runtime.authorityGenerationHash,
      authorityVersion: authority.version,
    }
    expect(
      Result.isFailure(
        yield* verifyBrokerStateVersion(sql, accountId, version, basis.command.intentId, false).pipe(Effect.result),
      ),
    ).toBe(true)
    return 'verified' as const
  })

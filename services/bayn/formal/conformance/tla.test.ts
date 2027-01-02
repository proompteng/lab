import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { Result, Schema } from 'effect'

import { MutationOperation } from '../../src/broker/alpaca-mutations/model'
import { AutonomousCycleSchema, CycleState } from '../../src/cycle/model'
import { DecisionReadinessReason, type DecisionReadiness } from '../../src/cycle/runner/readiness'
import {
  AccountStatus,
  Authority,
  DiscrepancyKind,
  IntentState,
  KillState,
  OrderSide,
  OrderStatus,
  OrderType,
  TimeInForce,
} from '../../src/execution/contracts'
import { ensureRecoveryDelay } from '../../src/execution/coordinator-decisions'
import { compareOrders } from '../../src/reconciliation/broker-order-comparison'
import { protectionCloseReducesPosition, type ProtectionCloseBasis } from '../../src/execution/protection-close-basis'
import { reconciliationIncompleteRestrictionReason } from '../../src/execution/authority'
import {
  completeExecutionControllerTick,
  decideExecutionControllerTick,
  executionControllerMaximumRecoveryWindow,
  nextExecutionControllerRecoveryWindow,
} from '../../src/execution/controller'
import { ExecutionControllerOutcome } from '../../src/execution/controller-status'
import {
  allowsOutcomeEvent,
  decideMutationAuthority,
  decideMutationStartReplay,
  expiredEntryCancellationAdmissionIsCurrent,
  mutationIdResult,
} from '../../src/execution/mutations/decisions'
import {
  MutationEventType,
  type ExpiredEntryCancellationAdmission,
  type ExpiredEntryCancellationFacts,
  type MutationEvent,
} from '../../src/execution/mutations/model'
import { nativeJevFixture } from '../../src/jev/native.test-support'
import { preflightTransfers, verifyExactTransfers } from '../../src/ledger-plan/verification'
import type { LedgerTransferRecord } from '../../src/ledger-plan/model'
import { decisionReadinessContinuationDelayMs } from '../../src/observe-composition/recovery-driver'
import {
  startBoundCyclePhase,
  startMultiCycleScheduler,
  stepBoundCyclePhase,
  stepMultiCycleScheduler,
} from '../../src/observe-composition/cycle-scheduler-machines'
import { coordinateMultiSymbolProtection } from '../../src/observe-composition/multi-symbol-protection-machine'
import { allocateMetaPortfolio } from '../../src/compounding/meta-allocator'
import { strictParseOptions } from '../../src/schemas'

const directory = process.env['BAYN_TLA_STATE_DIRECTORY']
const states = (model: string): readonly unknown[] => {
  if (directory === undefined) throw Error('Run verify:tla to produce the checked state space')
  const text = readFileSync(join(directory, model, `${model}.dump`), 'utf8')
  const blocks = text.split(/^State \d+:\s*$/m)
  if (blocks[0]?.trim() !== '' || blocks.length < 2) throw Error(`Missing TLC states for ${model}`)
  return blocks.slice(1).map((block) => {
    const field = /(\w+) \|-> (TRUE|FALSE|-?\d+|"[^"\\]*")/g
    const entries = [...block.matchAll(field)].map((match) => {
      const [, key, value] = match
      if (key === undefined || value === undefined) throw Error('Invalid TLC record field')
      const decoded: unknown = value === 'TRUE' ? true : value === 'FALSE' ? false : JSON.parse(value)
      return [key, decoded] as const
    })
    if (block.replace(field, '').replace(/[\s,[\]]/g, '') !== '' || entries.length === 0)
      throw Error(`Unsupported TLC state encoding in ${model}`)
    if (new Set(entries.map(([key]) => key)).size !== entries.length) throw Error('Duplicate TLC record fields')
    return Object.fromEntries(entries)
  })
}
const bool = Schema.Boolean
const int = Schema.Int
const ControllerState = Schema.Struct({
  active: bool,
  epoch: int,
  source: int,
  sequence: int,
  deliveryEpoch: int,
  deliverySource: int,
  deliverySequence: int,
  inFlight: bool,
  proposalEpoch: int,
  proposalSource: int,
  proposalSequence: int,
  staleCommit: bool,
  canAdvance: bool,
  canComplete: bool,
})
const EntryState = Schema.Struct({
  now: int,
  state: Schema.Enum(CycleState),
  snapshotBound: bool,
  decisionBound: bool,
  mode: Schema.Literals(['STREAM', 'ELIGIBILITY', 'AT_EXPIRY', 'INFERENCE_EXPIRED', 'RISK_EXPIRED']),
  inputReady: bool,
  wake: int,
  lastDelay: int,
  scheduled: bool,
  lastShort: bool,
  decisionAt: int,
  sawInput: bool,
  continuationDelay: int,
  deadline: int,
  normalDelay: int,
  retryDelay: int,
  eventPending: bool,
  admissionOpen: int,
  openDelivered: bool,
  eligibilityAt: int,
  secondUnboundActive: bool,
})
const RecoverySchedulerState = Schema.Struct({
  active: bool,
  scheduled: bool,
  due: bool,
  dependencyReady: bool,
  recovered: bool,
  recoveryWindow: int,
  deliveryParity: int,
  nextRecoveryWindow: int,
  maximumRecoveryWindow: int,
  canDeliver: bool,
})
const MutationState = Schema.Struct({
  operation: Schema.Enum(MutationOperation),
  closeOnly: bool,
  maximum: bool,
  effective: bool,
  killed: bool,
  systemRecovery: bool,
  generationExecution: bool,
  accountBound: bool,
  phase: Schema.Union([Schema.Literal('NONE'), Schema.Enum(MutationEventType)]),
  starts: int,
  authorizedStart: bool,
  filled: bool,
  postedA: int,
  postedB: int,
  corrupt: bool,
  duplicate: bool,
  accounted: bool,
  worker: int,
  pendingA1: bool,
  pendingA2: bool,
  pendingB1: bool,
  pendingB2: bool,
  submitLease: Schema.Literals(['NONE', 'ACTIVE']),
  submitClock: int,
  submitLeaseActive: bool,
  canRecoverStart: bool,
  prematureRecovery: bool,
  authorityAllowed: bool,
  mayStart: bool,
  preflightValid: bool,
  missingA: bool,
  missingB: bool,
  exact: bool,
  submitAccepted: bool,
  submitRejected: bool,
  submitDenied: bool,
  submitUnknown: bool,
  cancelAccepted: bool,
  cancelUnknown: bool,
  recoveryFound: bool,
  recoveryNotFound: bool,
  recoveryUnknown: bool,
})
const CancellationAdmissionState = Schema.Struct({
  phase: Schema.Literals(['Read', 'Admitted', 'Rejected']),
  authority: int,
  identity: int,
  clock: int,
  starts: int,
  admittedEligible: bool,
  eligible: bool,
  canAdmit: bool,
})
const PositionExitLivenessState = Schema.Struct({
  now: int,
  position: int,
  brokerCutReady: bool,
  iexReady: bool,
  exitPhase: Schema.Literals(['HOLDING', 'FLAT', 'CLOSE_MARKET_DATA_UNAVAILABLE', 'CLOSE_WINDOW_EXPIRED']),
  marketWakeSuppressed: bool,
  marketWakeThrottled: bool,
  usedBrokerMarkFallback: bool,
  closeAttempts: int,
  partialStopResidual: bool,
  siblingWaiting: bool,
  closeDueDowngradedToHeld: bool,
  effectiveExitAction: Schema.Literals(['LIQUIDATE', 'WAIT']),
})
const BrokerExecutionRaceState = Schema.Struct({
  position: int,
  accountedPosition: int,
  side: Schema.Literals(['BUY', 'SELL']),
  qty: int,
  killed: bool,
  closeOnly: bool,
  brokerPhase: Schema.Literals(['IDLE', 'SUBMIT_STARTED', 'SUBMIT_UNKNOWN', 'CANCEL_STARTED', 'FILLED', 'CANCELED']),
  reconcileRequired: bool,
  reducesPosition: bool,
  mayAdmitSubmit: bool,
  submitLease: Schema.Literals(['NONE', 'ACTIVE', 'EXPIRED']),
  brokerOrderObserved: bool,
  mutationDiscrepancy: bool,
  orderPresenceDiscrepancy: bool,
  prematureRecovery: bool,
})
const SelfImprovementGateState = Schema.Struct({
  state1: Schema.Literals(['PaperShadow', 'AuthorizedMicro', 'Qualified', 'CapitalAuthorized', 'Draining', 'Retired']),
  state2: Schema.Literals(['PaperShadow', 'AuthorizedMicro', 'Qualified', 'CapitalAuthorized', 'Draining', 'Retired']),
  manifest1: int,
  manifest2: int,
  evidence1: int,
  evidence2: int,
  applied1: bool,
  applied2: bool,
  alloc1: int,
  alloc2: int,
  pending1: int,
  pending2: int,
  allocEpoch1: int,
  allocEpoch2: int,
  live1: bool,
  live2: bool,
  symbolOwner: Schema.Literals(['NONE', 'S1', 'S2']),
  killEpoch: int,
  globalKilled: bool,
  floorEpoch: int,
  marketAvailable: bool,
  totalReserved: int,
  expReserved: int,
})
const hash = 'a'.repeat(64)
const revision = (source: number) => String(source).repeat(40)
const at = (seconds: number) => new Date(Date.parse('2026-09-04T14:31:02.000Z') + seconds * 1_000).toISOString()

describe.skipIf(directory === undefined)('TLC reachable states conform to production', () => {
  test('expired entry cancellation rechecks current authority, identity and freshness at admission', () => {
    const cases = Schema.decodeUnknownSync(
      Schema.Array(CancellationAdmissionState),
      strictParseOptions,
    )(states('CancellationAdmission'))
    const admission: ExpiredEntryCancellationAdmission = {
      accountId: 'account',
      authorityGenerationHash: hash,
      authorityVersion: 1,
      intentId: hash,
      clientOrderId: 'client',
      brokerOrderId: 'parent',
      observedAt: at(0),
      validUntil: at(1),
    }
    expect(new Set(cases.map((s) => s.authority)).size).toBe(9)
    expect(new Set(cases.map((s) => s.identity)).size).toBe(8)
    expect(new Set(cases.map((s) => s.clock)).size).toBe(4)
    expect(cases.some((s) => s.phase === 'Admitted' && !s.eligible && s.admittedEligible)).toBe(true)
    expect(cases.some((s) => s.phase === 'Rejected' && s.starts === 0)).toBe(true)
    for (const s of cases) {
      const facts: ExpiredEntryCancellationFacts = {
        accountId: s.identity === 1 ? 'other-account' : admission.accountId,
        authorityGenerationHash: s.authority === 6 ? 'b'.repeat(64) : admission.authorityGenerationHash,
        authorityVersion: s.authority === 7 ? 2 : admission.authorityVersion,
        maximum: s.authority === 5 ? Authority.Observe : Authority.Execution,
        effective: [1, 2, 3, 8].includes(s.authority) ? Authority.Observe : Authority.Execution,
        killState: [1, 2, 4, 8].includes(s.authority) ? KillState.Active : KillState.Clear,
        ...(s.authority === 1 ? { reason: reconciliationIncompleteRestrictionReason } : {}),
        ...(s.authority === 2 ? { reason: 'operator requested PAPER stop' } : {}),
        intentId: s.identity === 2 ? 'b'.repeat(64) : admission.intentId,
        intentAuthorityGenerationHash: s.identity === 3 ? 'b'.repeat(64) : admission.authorityGenerationHash,
        clientOrderId: s.identity === 4 ? 'other-client' : admission.clientOrderId,
        side: s.identity === 6 ? OrderSide.Sell : OrderSide.Buy,
        brokerOrderId: s.identity === 5 ? 'other-parent' : admission.brokerOrderId,
        admittedAt: at(s.clock - 1),
      }
      expect(expiredEntryCancellationAdmissionIsCurrent(admission, s.identity === 7 ? undefined : facts)).toBe(
        s.eligible,
      )
      expect(s.canAdmit).toBe(s.phase === 'Read' && s.eligible)
    }
  })

  test('recovery window transitions retain bounded production counters at saturation', () => {
    const cases = Schema.decodeUnknownSync(
      Schema.Array(RecoverySchedulerState),
      strictParseOptions,
    )(states('RecoveryScheduler'))
    expect(cases.some((s) => !s.active)).toBe(true)
    expect(cases.some((s) => s.recovered)).toBe(true)
    for (const parity of [0, 1]) {
      expect(
        cases.some(
          (s) =>
            s.active &&
            !s.dependencyReady &&
            s.canDeliver &&
            s.recoveryWindow === executionControllerMaximumRecoveryWindow &&
            s.deliveryParity === parity,
        ),
      ).toBe(true)
    }
    for (const s of cases) {
      expect(s.maximumRecoveryWindow).toBe(executionControllerMaximumRecoveryWindow)
      expect(nextExecutionControllerRecoveryWindow(s.recoveryWindow)).toBe(s.nextRecoveryWindow)
    }
  })

  test('controller delivery and completion guards reject stale epochs, sequences and worker sources', () => {
    const cases = Schema.decodeUnknownSync(Schema.Array(ControllerState), strictParseOptions)(states('Controller'))
    expect(cases.some((s) => s.canAdvance)).toBe(true)
    expect(cases.some((s) => s.inFlight && !s.canComplete)).toBe(true)
    expect(cases.some((s) => !s.active)).toBe(true)
    expect(cases.some((s) => s.epoch === 2 && s.sequence === 2)).toBe(true)
    for (const s of cases) {
      const state = {
        schemaVersion: 1,
        active: s.active,
        epoch: s.epoch,
        sourceRevision: revision(s.source),
        planHash: hash,
        initialSequence: 0,
        nextSequence: s.sequence,
        nextDueAt: at(0),
        marketEligibleAt: at(0),
      } as const
      const tick = {
        schemaVersion: 'bayn.execution-controller-tick.v1',
        epoch: s.deliveryEpoch,
        sequence: s.deliverySequence,
      } as const
      const advance = decideExecutionControllerTick(state, tick, hash, revision(s.deliverySource))
      expect(Result.isSuccess(advance) && advance.success._tag === 'Advance').toBe(s.canAdvance)
      for (const nextWakeAt of [undefined, at(1), at(4)]) {
        const complete = completeExecutionControllerTick(
          state,
          {
            ...tick,
            epoch: s.proposalEpoch,
            sequence: s.proposalSequence,
          },
          {
            completedAt: at(1),
            outcome: {
              _tag: ExecutionControllerOutcome.Completed,
              receiptHash: hash,
              nextDelayMs: 1_000,
              ...(nextWakeAt === undefined ? {} : { nextWakeAt }),
            },
          },
          revision(s.proposalSource),
        )
        expect(Result.isSuccess(complete)).toBe(s.canComplete)
        if (Result.isSuccess(complete)) {
          expect(complete.success.nextSequence).toBe(s.sequence + 1)
          expect(complete.success.epoch).toBe(s.epoch)
          expect(complete.success.sourceRevision).toBe(revision(s.source))
          expect(complete.success.nextDueAt).toBe(nextWakeAt)
          expect(complete.success.marketEligibleAt).toBeUndefined()
        }
      }
    }
  })

  test('stream waits and named timers retain the original admission, binding and eligibility deadlines', () => {
    const cases = Schema.decodeUnknownSync(Schema.Array(EntryState), strictParseOptions)(states('EntryRecovery'))
    const native = nativeJevFixture()
    const base = Schema.decodeUnknownSync(
      AutonomousCycleSchema,
      strictParseOptions,
    )({
      ...native.draft,
      state: CycleState.Active,
      bindings: {},
      stateVersion: 1,
      createdAt: at(0),
      updatedAt: at(0),
    })
    expect(new Set(cases.map((s) => s.mode)).size).toBe(5)
    expect(cases.some((s) => s.state === CycleState.Completed && s.sawInput)).toBe(true)
    expect(cases.some((s) => s.state === CycleState.Blocked && !s.sawInput)).toBe(true)
    expect(cases.some((s) => s.continuationDelay > 0)).toBe(true)
    expect(cases.some((s) => s.now === s.deadline && s.continuationDelay === 0)).toBe(true)
    expect(cases.some((s) => s.mode === 'STREAM' && !s.eventPending && !s.scheduled && !s.inputReady)).toBe(true)
    expect(cases.some((s) => s.mode === 'ELIGIBILITY' && s.scheduled && s.wake === s.eligibilityAt)).toBe(true)
    expect(cases.some((s) => s.now < s.admissionOpen && s.continuationDelay === 0)).toBe(true)
    const atMillis = (milliseconds: number) => new Date(Date.parse(at(0)) + milliseconds).toISOString()
    for (const s of cases) {
      const readiness: DecisionReadiness =
        s.mode === 'RISK_EXPIRED'
          ? {
              reason: DecisionReadinessReason.ExecutionRiskExpired,
              message: 'Expired original risk clock',
              riskClockRejection: {
                schemaVersion: 'bayn.intent-risk-clock-rejection.v1',
                violation: 'EXPIRED',
                intentId: hash,
                decisionId: hash,
                decidedAt: atMillis(s.now - 3),
                updatedAt: atMillis(s.now - 2),
                expiresAt: atMillis(s.now - 1),
                checkedAt: atMillis(s.now),
              },
            }
          : {
              reason:
                s.mode === 'INFERENCE_EXPIRED'
                  ? DecisionReadinessReason.InferenceExpired
                  : DecisionReadinessReason.SnapshotUnavailable,
              message: 'Original stream eligibility and admission',
              ...(s.mode === 'ELIGIBILITY'
                ? { availableAt: atMillis(s.eligibilityAt) }
                : s.mode === 'AT_EXPIRY'
                  ? { availableAt: atMillis(s.deadline) }
                  : {}),
            }
      const actual = decisionReadinessContinuationDelayMs(
        {
          outcome: 'RECOVERED',
          action: 'WAITING',
          observedAt: atMillis(s.now),
          cycle: {
            ...base,
            state: s.state,
            window: {
              ...base.window,
              submissionOpenAt: atMillis(s.admissionOpen),
              submissionCutoffAt: atMillis(s.deadline),
            },
            bindings: {
              ...(s.snapshotBound ? { snapshotId: hash } : {}),
              ...(s.decisionBound ? { decisionHash: hash } : {}),
            },
          },
          readiness,
        },
        s.normalDelay,
        atMillis(s.now),
      )
      expect(actual ?? 0).toBe(s.continuationDelay)
      if (s.now === s.deadline && s.secondUnboundActive) {
        let scheduler = stepMultiCycleScheduler(startMultiCycleScheduler(), { type: 'BOUND_SCAN_DONE' })
        scheduler = stepMultiCycleScheduler(scheduler, {
          type: 'SELECT_UNBOUND',
          hasExpiredUnbound: true,
          hasActiveUnbound: true,
          concurrentMode: true,
          mutationCapable: true,
        })
        expect(scheduler.matches('TerminalizeExpiredUnbound')).toBe(true)
      }
    }
  })

  test('mutation authority, immutable start replay and every reachable outcome agree with production', () => {
    const cases = Schema.decodeUnknownSync(Schema.Array(MutationState), strictParseOptions)(states('MutationLedger'))
    expect(cases.some((s) => s.phase === MutationEventType.SubmitUnknown && !s.mayStart)).toBe(true)
    expect(
      cases.some((s) => s.operation === MutationOperation.Submit && s.killed && s.closeOnly && s.authorityAllowed),
    ).toBe(true)
    expect(
      cases.some((s) => s.operation === MutationOperation.Submit && s.killed && !s.systemRecovery && s.closeOnly),
    ).toBe(true)
    expect(cases.some((s) => !s.authorityAllowed)).toBe(true)
    expect(cases.some((s) => s.worker === 2 && s.starts === 1)).toBe(true)
    expect(
      cases.some(
        (s) =>
          s.operation === MutationOperation.Submit &&
          s.phase === MutationEventType.SubmitStarted &&
          s.submitClock === 1 &&
          s.submitLeaseActive &&
          !s.canRecoverStart,
      ),
    ).toBe(true)
    expect(
      cases.some(
        (s) =>
          s.operation === MutationOperation.Submit &&
          s.phase === MutationEventType.SubmitStarted &&
          s.submitClock === 2 &&
          !s.submitLeaseActive &&
          s.canRecoverStart,
      ),
    ).toBe(true)
    for (const s of cases) {
      const authority = decideMutationAuthority(
        s.operation,
        {
          maximum: s.maximum ? Authority.Execution : Authority.Observe,
          effective: s.effective ? Authority.Execution : Authority.Observe,
          killState: s.killed ? KillState.Active : KillState.Clear,
          reason: s.systemRecovery ? reconciliationIncompleteRestrictionReason : 'operator hold',
          generationHash: hash,
          generationMaximum: s.generationExecution ? Authority.Execution : Authority.Observe,
          generationAccountId: s.accountBound ? 'account' : null,
        },
        s.closeOnly,
      )
      expect(Result.isSuccess(authority)).toBe(s.authorityAllowed)
      const input = { intentId: hash, requestHash: hash, consistencyDelayMs: 1_000, occurredAt: at(0) }
      const existing: MutationEvent | undefined =
        s.phase === 'NONE'
          ? undefined
          : {
              schemaVersion: 'bayn.paper-mutation-event.v1',
              eventId: hash,
              mutationId: Result.getOrThrow(mutationIdResult(hash, s.operation)),
              intentId: hash,
              sequence: 1,
              operation: s.operation,
              eventType: s.phase,
              requestHash: hash,
              consistencyDelayMs: 1_000,
              occurredAt: at(0),
            }
      const replay = decideMutationStartReplay(s.operation, input, existing)
      expect(Result.isSuccess(authority) && Result.isSuccess(replay) && replay.success._tag === 'BeginMutation').toBe(
        s.mayStart,
      )
      if (existing !== undefined) {
        expect(
          Result.isFailure(decideMutationStartReplay(s.operation, { ...input, requestHash: 'b'.repeat(64) }, existing)),
        ).toBe(true)
      }
      for (const [key, event] of [
        ['submitAccepted', MutationEventType.SubmitAccepted],
        ['submitRejected', MutationEventType.SubmitRejected],
        ['submitDenied', MutationEventType.SubmitDenied],
        ['submitUnknown', MutationEventType.SubmitUnknown],
        ['cancelAccepted', MutationEventType.CancelAccepted],
        ['cancelUnknown', MutationEventType.CancelUnknown],
        ['recoveryFound', MutationEventType.RecoveryFound],
        ['recoveryNotFound', MutationEventType.RecoveryNotFound],
        ['recoveryUnknown', MutationEventType.RecoveryUnknown],
      ] as const) {
        expect(s.phase !== 'NONE' && allowsOutcomeEvent(s.phase, event)).toBe(s[key])
      }
      if (s.phase !== 'NONE') {
        expect(allowsOutcomeEvent(s.phase, MutationEventType.SubmitStarted)).toBe(false)
        expect(allowsOutcomeEvent(s.phase, MutationEventType.CancelStarted)).toBe(false)
      }
      if (
        s.operation === MutationOperation.Submit &&
        s.phase === MutationEventType.SubmitStarted &&
        existing !== undefined
      ) {
        const startMs = Date.parse(existing.occurredAt)
        const leaseExpiresAt = s.submitLease === 'ACTIVE' ? at(35) : undefined
        const nowMs = s.submitClock === 0 ? startMs + 500 : s.submitClock === 1 ? startMs + 2_000 : startMs + 35_000
        const recoveryReady = ensureRecoveryDelay(MutationOperation.Submit, existing, nowMs, leaseExpiresAt)
        expect(Result.isSuccess(recoveryReady)).toBe(s.canRecoverStart)
      }
    }
  }, 20_000)

  test('every reachable partial ledger posting uses production preflight and exact metadata verification', () => {
    const cases = Schema.decodeUnknownSync(Schema.Array(MutationState), strictParseOptions)(states('MutationLedger'))
    const transfer = (id: bigint): LedgerTransferRecord => ({
      id,
      debit_account_id: 10n,
      credit_account_id: 20n,
      amount: 1_000_000n,
      pending_id: 0n,
      user_data_128: 30n,
      user_data_64: 40n,
      user_data_32: 50,
      timeout: 0,
      ledger: 7_002,
      code: 1,
      flags: 0,
      timestamp: 0n,
    })
    const expected = [transfer(1n), transfer(2n)]
    expect(cases.some((s) => s.postedA === 1 && s.postedB === 0)).toBe(true)
    expect(cases.some((s) => s.postedA === 0 && s.postedB === 1)).toBe(true)
    expect(cases.some((s) => s.pendingA1 && s.pendingA2 && s.postedA === 0)).toBe(true)
    expect(cases.some((s) => s.postedA === 1 && (s.pendingA1 || s.pendingA2))).toBe(true)
    expect(cases.some((s) => s.accounted && s.exact)).toBe(true)
    expect(cases.some((s) => s.corrupt && !s.preflightValid)).toBe(true)
    expect(cases.some((s) => s.duplicate && !s.preflightValid)).toBe(true)
    for (const s of cases) {
      const existing = expected
        .filter((t) => (t.id === 1n ? s.postedA === 1 : s.postedB === 1))
        .map((t) => (s.corrupt ? { ...t, amount: t.amount + 1n } : t))
      if (s.duplicate) {
        const first = existing[0]
        if (first === undefined) throw Error('Invalid duplicate-posting state')
        existing.push(first)
      }
      const preflight = preflightTransfers(expected, existing)
      expect(Result.isSuccess(preflight)).toBe(s.preflightValid)
      expect(Result.isSuccess(preflight) && preflight.success.some((t) => t.id === 1n)).toBe(s.missingA)
      expect(Result.isSuccess(preflight) && preflight.success.some((t) => t.id === 2n)).toBe(s.missingB)
      expect(
        Result.isSuccess(verifyExactTransfers('verify-existing-transfers', 'TLC replay', existing, expected)),
      ).toBe(s.exact)
    }
  })

  test('position exit liveness throttles unavailable close data and suppresses expired close-window wakes', () => {
    const cases = Schema.decodeUnknownSync(
      Schema.Array(PositionExitLivenessState),
      strictParseOptions,
    )(states('PositionExitLiveness'))
    expect(cases.some((s) => s.exitPhase === 'FLAT' && s.usedBrokerMarkFallback)).toBe(true)
    expect(cases.some((s) => s.exitPhase === 'CLOSE_WINDOW_EXPIRED' && s.marketWakeSuppressed)).toBe(true)
    expect(cases.some((s) => s.exitPhase === 'CLOSE_MARKET_DATA_UNAVAILABLE' && s.marketWakeThrottled)).toBe(true)
    expect(cases.some((s) => s.position < 0)).toBe(true)
    expect(cases.some((s) => s.position > 0)).toBe(true)
    const state = {
      schemaVersion: 1,
      active: true,
      epoch: 1,
      sourceRevision: revision(1),
      planHash: hash,
      initialSequence: 0,
      nextSequence: 0,
      nextDueAt: at(0),
      marketEligibleAt: at(0),
    } as const
    const tick = { schemaVersion: 'bayn.execution-controller-tick.v1', epoch: 1, sequence: 0 } as const
    for (const s of cases) {
      if (s.exitPhase === 'CLOSE_WINDOW_EXPIRED') {
        const completed = Result.getOrThrow(
          completeExecutionControllerTick(
            state,
            tick,
            {
              completedAt: at(1),
              outcome: { _tag: ExecutionControllerOutcome.Completed, receiptHash: hash, nextDelayMs: 30_000 },
              observation: {
                result: 'SUCCESS',
                outcome: 'WAITING',
                waitReason: 'CLOSE_WINDOW_EXPIRED',
                observedAt: at(1),
              },
            },
            revision(1),
          ),
        )
        expect(completed.marketDataWakeSuppressed === true).toBe(s.marketWakeSuppressed)
      }
      if (s.exitPhase === 'CLOSE_MARKET_DATA_UNAVAILABLE') {
        const completed = Result.getOrThrow(
          completeExecutionControllerTick(
            state,
            tick,
            {
              completedAt: at(1),
              outcome: {
                _tag: ExecutionControllerOutcome.Completed,
                receiptHash: hash,
                nextDelayMs: 30_000,
                nextWakeAt: at(31),
              },
              observation: {
                result: 'SUCCESS',
                outcome: 'WAITING',
                waitReason: 'CLOSE_MARKET_DATA_UNAVAILABLE',
                observedAt: at(1),
              },
            },
            revision(1),
          ),
        )
        expect(completed.marketEligibleAt === at(31)).toBe(s.marketWakeThrottled)
      }
      if (s.partialStopResidual && s.siblingWaiting) {
        const coordinated = coordinateMultiSymbolProtection([
          {
            priority: 'LIQUIDATE',
            descriptor: { id: 'liq-a', symbol: 'AAPL', subRank: 0, liquidationUrgency: 0, hasExitTarget: true },
            payload: 'LIQUIDATE' as const,
          },
          {
            priority: 'WAIT',
            descriptor: { id: 'wait-b', symbol: 'MSFT', subRank: 0 },
            payload: 'WAIT' as const,
          },
        ])
        expect(coordinated._tag === 'Selected' && coordinated.winner === 'LIQUIDATE').toBe(
          s.effectiveExitAction === 'LIQUIDATE',
        )
      }
      if (s.now >= 2) {
        let phase = stepBoundCyclePhase(startBoundCyclePhase(), {
          type: 'START',
          closeDue: true,
          entryRequiresCloseOnlyContainment: true,
          hasPerLegClosure: false,
        })
        phase = stepBoundCyclePhase(phase, {
          type: 'PROTECTION_RESULT',
          outcome: 'Complete',
          hasCommittedClosure: true,
        })
        phase = stepBoundCyclePhase(phase, { type: 'CLOSURE_RESULT', outcome: 'LegSettled' })
        expect(phase.matches('ReturnHeld')).toBe(s.closeDueDowngradedToHeld)
      }
    }
  })

  test('broker execution races enforce signed position reduction on both long and short close orders', () => {
    const cases = Schema.decodeUnknownSync(
      Schema.Array(BrokerExecutionRaceState),
      strictParseOptions,
    )(states('BrokerExecutionRaces'))
    expect(cases.some((s) => s.brokerPhase === 'SUBMIT_UNKNOWN' && s.reconcileRequired)).toBe(true)
    expect(cases.some((s) => s.brokerPhase === 'CANCEL_STARTED' && s.reconcileRequired)).toBe(true)
    expect(cases.some((s) => s.brokerPhase === 'FILLED' && s.accountedPosition !== s.position)).toBe(true)
    expect(cases.some((s) => s.killed && s.closeOnly && s.mayAdmitSubmit && s.position < 0 && s.side === 'BUY')).toBe(
      true,
    )
    expect(cases.some((s) => s.killed && s.closeOnly && s.mayAdmitSubmit && s.position > 0 && s.side === 'SELL')).toBe(
      true,
    )
    expect(
      cases.some(
        (s) =>
          s.brokerPhase === 'SUBMIT_STARTED' &&
          s.submitLease === 'ACTIVE' &&
          s.brokerOrderObserved &&
          !s.mutationDiscrepancy &&
          !s.orderPresenceDiscrepancy,
      ),
    ).toBe(true)
    expect(
      cases.some(
        (s) =>
          s.brokerPhase === 'SUBMIT_STARTED' &&
          s.submitLease === 'EXPIRED' &&
          s.brokerOrderObserved &&
          s.mutationDiscrepancy &&
          s.orderPresenceDiscrepancy,
      ),
    ).toBe(true)
    for (const s of cases) {
      if (s.brokerPhase === 'SUBMIT_STARTED' || s.brokerPhase === 'SUBMIT_UNKNOWN') {
        const qtyAtoms = String(BigInt(s.qty) * 1_000_000_000n)
        const intentSide = s.side === 'BUY' ? OrderSide.Buy : OrderSide.Sell
        const leaseExpiresAt = s.submitLease === 'ACTIVE' ? at(35) : s.submitLease === 'EXPIRED' ? at(1) : undefined
        const reconciledAt = at(2)
        const comparison = Result.getOrThrow(
          compareOrders({
            accountId: 'account',
            stateHash: hash,
            account: {
              schemaVersion: 'bayn.paper-account-snapshot.v2',
              accountId: 'account',
              status: AccountStatus.Active,
              currency: 'USD',
              cashMicros: '1000000000',
              equityMicros: '1000000000',
              buyingPowerMicros: '1000000000',
              cryptoFeeTier: null,
              observedAt: reconciledAt,
            },
            positions: [],
            orders: s.brokerOrderObserved
              ? [
                  {
                    schemaVersion: 'bayn.order.v3',
                    accountId: 'account',
                    brokerOrderId: 'broker-order-1',
                    clientOrderId: 'client-order-1',
                    intentId: hash,
                    symbol: 'GOOGL',
                    side: intentSide,
                    orderType: OrderType.Limit,
                    timeInForce: TimeInForce.Day,
                    quantityAtoms: qtyAtoms,
                    filledQuantityAtoms: '0',
                    limitPriceMicros: '100000000',
                    status: OrderStatus.New,
                    observedAt: reconciledAt,
                  },
                ]
              : [],
            fills: [],
            intents: [
              {
                intentId: hash,
                clientOrderId: 'client-order-1',
                symbol: 'GOOGL',
                side: intentSide,
                orderType: OrderType.Limit,
                submittedOrderType: OrderType.Limit,
                submittedQuantityAtoms: qtyAtoms,
                submittedLimitPriceMicros: '100000000',
                timeInForce: TimeInForce.Day,
                quantityAtoms: qtyAtoms,
                state: s.brokerPhase === 'SUBMIT_STARTED' ? IntentState.IoStarted : IntentState.Unknown,
                expectsBrokerOrder: false,
                unknownSince: at(0),
                ...(leaseExpiresAt === undefined ? {} : { submitLeaseExpiresAt: leaseExpiresAt }),
              },
            ],
            durableFills: [],
            projectedPositions: [],
            expectedCashMicros: '1000000000',
            valuation: {
              schemaVersion: 'bayn.paper-valuation.v1',
              valuationId: hash,
              accountId: 'account',
              sourceHash: hash,
              cashMicros: '1000000000',
              longMarketValueMicros: '0',
              shortMarketValueMicros: '0',
              equityMicros: '1000000000',
              asOf: reconciledAt,
            },
            accountingHash: hash,
            ledgerExact: true,
            reconciledAt,
          }),
        )
        expect(comparison.some((item) => item.kind === DiscrepancyKind.Mutation)).toBe(s.mutationDiscrepancy)
        expect(
          comparison.some((item) => item.kind === DiscrepancyKind.Order && item.identity.endsWith(':presence')),
        ).toBe(s.orderPresenceDiscrepancy)
      }
      if (s.position === 0) {
        expect(s.reducesPosition).toBe(false)
        continue
      }
      const basis: ProtectionCloseBasis = {
        proofId: hash,
        accountId: 'account',
        cycleId: hash,
        reconciliationId: hash,
        authorityGenerationHash: hash,
        protectionIntentId: hash,
        symbol: 'GOOGL',
        signedQuantityAtoms: String(BigInt(s.position) * 1_000_000_000n),
        checkedAt: at(0),
        releasedOrderIds: ['child-1', 'child-2'],
      }
      const reduces = protectionCloseReducesPosition(basis, {
        accountId: 'account',
        cycleId: hash,
        authorityGenerationHash: hash,
        symbol: 'GOOGL',
        side: s.side === 'BUY' ? OrderSide.Buy : OrderSide.Sell,
        quantityAtoms: String(BigInt(s.qty) * 1_000_000_000n),
        orderType: OrderType.Limit,
      })
      expect(reduces).toBe(s.reducesPosition)
    }
  })

  test('self-improvement gate enforces aggregate experiment budget, kill dominance and disjoint symbol ownership', () => {
    const cases = Schema.decodeUnknownSync(
      Schema.Array(SelfImprovementGateState),
      strictParseOptions,
    )(states('SelfImprovementGate'))
    expect(cases.some((s) => s.state1 === 'AuthorizedMicro' && !s.live1 && s.expReserved === 1)).toBe(true)
    expect(cases.some((s) => s.state1 === 'Qualified' && !s.live1)).toBe(true)
    expect(cases.some((s) => s.state1 === 'CapitalAuthorized' && s.live1)).toBe(true)
    expect(cases.some((s) => s.state1 === 'Draining' && s.pending1 > 0 && s.symbolOwner === 'S1')).toBe(true)
    expect(cases.some((s) => s.globalKilled && s.killEpoch === 1 && s.alloc1 === 0 && s.alloc2 === 0)).toBe(true)
    expect(cases.some((s) => !s.globalKilled && s.killEpoch === 1)).toBe(true)

    for (const s of cases) {
      expect(s.totalReserved <= 2).toBe(true)
      expect(s.expReserved <= 1).toBe(true)
      if (s.globalKilled) {
        expect(s.alloc1).toBe(0)
        expect(s.alloc2).toBe(0)
        expect(s.live1).toBe(false)
        expect(s.live2).toBe(false)
      }
      const plan = Result.getOrThrow(
        allocateMetaPortfolio({
          globalKill: s.globalKilled,
          totalCapMicros: '2000000',
          aggregateExperimentCapMicros: '1000000',
          shadowMicroCapMicros: '1000000',
          sleeves: [
            {
              sleeveId: 'S1',
              scoreMicros: s.globalKilled ? '1000000' : s.alloc1 > 0 ? String(s.alloc1 * 1_000_000) : '0',
              promoted: s.globalKilled ? true : s.live1,
              decayed: s.globalKilled ? false : s.state1 === 'Draining' || s.state1 === 'Retired',
              killed: false,
              maxWeightMicros: '2000000',
              ownedSymbols: ['QQQ'],
            },
            {
              sleeveId: 'S2',
              scoreMicros: s.globalKilled ? '1000000' : s.alloc2 > 0 ? String(s.alloc2 * 1_000_000) : '0',
              promoted: s.globalKilled ? true : s.live2,
              decayed: s.globalKilled ? false : s.state2 === 'Draining' || s.state2 === 'Retired',
              killed: false,
              maxWeightMicros: '2000000',
              ownedSymbols: [s.globalKilled ? 'SPY' : 'QQQ'],
            },
          ],
        }),
      )
      expect(BigInt(plan.allocatedMicros) <= 2_000_000n).toBe(true)
      expect(BigInt(plan.experimentAllocatedMicros) <= 1_000_000n).toBe(true)
      if (s.globalKilled) {
        expect(plan.allocatedMicros).toBe('0')
      }
    }

    // Explicit production conformance controls for aggregate experiment cap & overlapping symbol writers
    const aggCheck = Result.getOrThrow(
      allocateMetaPortfolio({
        globalKill: false,
        totalCapMicros: '2000000',
        aggregateExperimentCapMicros: '1000000',
        shadowMicroCapMicros: '1000000',
        sleeves: [
          {
            sleeveId: 'exp-1',
            scoreMicros: '1000000',
            promoted: false,
            decayed: false,
            killed: false,
            maxWeightMicros: '1000000',
            ownedSymbols: ['SPY'],
          },
          {
            sleeveId: 'exp-2',
            scoreMicros: '1000000',
            promoted: false,
            decayed: false,
            killed: false,
            maxWeightMicros: '1000000',
            ownedSymbols: ['IWM'],
          },
        ],
      }),
    )
    expect(aggCheck.experimentAllocatedMicros).toBe('1000000')

    const overlapCheck = allocateMetaPortfolio({
      globalKill: false,
      totalCapMicros: '2000000',
      aggregateExperimentCapMicros: '1000000',
      shadowMicroCapMicros: '1000000',
      sleeves: [
        {
          sleeveId: 'S1',
          scoreMicros: '1000000',
          promoted: true,
          decayed: false,
          killed: false,
          maxWeightMicros: '1000000',
          ownedSymbols: ['QQQ'],
        },
        {
          sleeveId: 'S2',
          scoreMicros: '1000000',
          promoted: true,
          decayed: false,
          killed: false,
          maxWeightMicros: '1000000',
          ownedSymbols: ['QQQ'],
        },
      ],
    })
    expect(Result.isFailure(overlapCheck)).toBe(true)
  })
})

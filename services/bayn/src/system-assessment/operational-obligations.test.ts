import { beforeAll, describe, expect, test } from 'bun:test'
import { Effect, Result, Schema } from 'effect'

import { BrokerEnvironment, BrokerProvider, makeBrokerIdentity } from '../broker/identity'
import { retainAutonomousCyclePassObservation } from '../cycle/runner/pass-decisions'
import { OrderSide } from '../execution/contracts'
import { canonicalHashV1Result, sha256 } from '../hash'
import { accountProtectionFixture } from '../jev/account-protection.test-support'
import { decideJevPositionHold } from '../jev/hold'
import { nativeJevFixture } from '../jev/native.test-support'
import { decodeJevPortfolio, JevPurpose } from '../jev/portfolio'
import { jevPricingQuery } from '../jev/runtime'
import { IntradaySnapshotPurpose } from '../market-data/intraday/model'
import { persistIntradayRecordRows } from '../market-data/intraday/verification'
import { protectedAccountAdmission } from '../observe-composition/account-admission'
import { IsoDateSchema } from '../schemas'
import { reconciledStateHash } from '../simulation-reconciliation/broker-model'
import { makeIntradayMomentumTestSnapshot } from '../strategy/intraday-momentum/test-support'
import { isProtectedEntryTarget } from '../strategy/runtime-decision'
import { streamingFixtureFromRaw } from '../testing/streaming-market-fixture'
import { qualificationCalendar } from './calendar'
import { persistenceDocumentFixture } from './decision-persistence.test-support'
import { ControllerPassEvidenceSchema, positionHoldWork, type ControllerPassEvidence } from './decision-work'
import { registrationFixture, testHash } from './fixtures.test-support'
import {
  bindOperationalObligations,
  registeredControllerWork,
  verifyRetainedOperationalV1Obligations,
} from './operational-obligations'
import { operationalRegistrationFixture } from './operational-period.test-support'
import type { ScheduledEvaluation } from './policy'
import { measureReliability, ObligationClass, ObligationOutcome } from './reliability'
import type { SystemSourceCut } from './source-cut'
import { emptySourceCutFixture } from './source-cut.test-support'

type SourceDecision = SystemSourceCut['decisions'][number]

const buildHoldFixture = async () => {
  const entryDoc = await Effect.runPromise(persistenceDocumentFixture)
  const entryStrategy = entryDoc.strategyDecision
  if (!isProtectedEntryTarget(entryStrategy)) throw new Error('Expected protected entry target')
  const symbol = entryStrategy.selectedSymbols[0]!
  const plan = entryStrategy.exitPolicy.plans[symbol]!
  const accountId = entryDoc.bindings.accountId
  const entryObservedAt = entryStrategy.evidence.observation.observedAt
  const holdObservedAt = new Date(Date.parse(entryObservedAt) + 60_000).toISOString()
  const managed = nativeJevFixture(JevPurpose.Manage, holdObservedAt, accountId)
  if (managed.portfolio.purpose !== JevPurpose.Manage) throw new Error('Expected managed portfolio')

  const entryPrice =
    'maximumEntryPriceMicros' in plan.levels
      ? BigInt(plan.levels.maximumEntryPriceMicros)
      : BigInt(plan.levels.minimumEntryPriceMicros)
  const safePrice = (BigInt(plan.levels.stopPriceMicros) + BigInt(plan.levels.profitLimitPriceMicros)) / 2n
  const previous = managed.portfolio.brokerState
  const state = {
    ...previous,
    positions: previous.positions.map((p) => ({
      ...p,
      symbol,
      quantityAtoms: '5000000000',
      averageEntryPriceMicros: entryPrice.toString(),
      costBasisMicros: (entryPrice * 5n).toString(),
      marketPriceMicros: safePrice.toString(),
      marketValueMicros: (safePrice * 5n).toString(),
      unrealizedPnlMicros: ((safePrice - entryPrice) * 5n).toString(),
    })),
    orders: previous.orders.map((o) => ({ ...o, symbol, side: OrderSide.Buy })),
  }
  const stateHash = Result.getOrThrow(reconciledStateHash(state))
  const portfolio = Result.getOrThrow(
    decodeJevPortfolio({
      ...managed.portfolio,
      entryDecisionHash: entryDoc.contentHash,
      exitPolicy: entryStrategy.exitPolicy,
      entryFills: managed.portfolio.entryFills.map((f) => ({
        ...f,
        symbol,
        side: OrderSide.Buy,
        priceAtoms: (entryPrice * 1000n).toString(),
        occurredAt: entryObservedAt,
      })),
      brokerState: {
        ...state,
        reconciliation: { ...previous.reconciliation, expectedHash: stateHash, observedHash: stateHash },
      },
    }),
  )
  const query = Result.getOrThrow(
    jevPricingQuery(
      managed.draft,
      managed.protocol,
      managed.snapshot.manifest.calendar,
      holdObservedAt,
      [symbol],
      IntradaySnapshotPurpose.Liquidation,
    ),
  )
  const raw = makeIntradayMomentumTestSnapshot(managed.protocol, { ...query, archiveWatermarks: [] })
  const bid = Number(safePrice) / 1e6
  const snapshot = streamingFixtureFromRaw(
    { ...raw, quotes: raw.quotes.map((q) => ({ ...q, bidPrice: bid, askPrice: bid + 0.01 })) },
    query,
  ).snapshot
  const hold = Result.getOrThrow(
    decideJevPositionHold({
      cycleId: entryDoc.bindings.cycleId,
      sessionDate: managed.snapshot.manifest.sessionDate,
      protocol: managed.protocol,
      portfolio,
      observedAt: holdObservedAt,
      authorityGenerationHash: entryDoc.bindings.authorityGenerationHash,
      source: { manifest: snapshot.manifest, rows: Result.getOrThrow(persistIntradayRecordRows(snapshot)) },
    }),
  )
  const { preflight, policy } = await accountProtectionFixture()
  const protectionDecision = protectedAccountAdmission(
    preflight,
    policy,
    entryDoc.bindings.authorityGenerationHash,
    preflight.brokerState.account.observedAt,
  )
  if (protectionDecision === undefined) throw new Error('Expected account-protection decision')

  const identity = Result.getOrThrow(
    makeBrokerIdentity({
      schemaVersion: 'bayn.broker-identity.v2',
      provider: BrokerProvider.Alpaca,
      environment: BrokerEnvironment.Sandbox,
      accountId,
    }),
  )
  const baseRegistration = registrationFixture()
  const session = Result.getOrThrow(qualificationCalendar(snapshot.manifest.calendar)).sessions[0]!
  const registration = {
    ...baseRegistration,
    calendar: { ...baseRegistration.calendar, sessions: [session] },
    policies: baseRegistration.policies.map((p) =>
      p.policy === 'JEV'
        ? {
            ...p,
            accountBindingHash: testHash({ schemaVersion: 'bayn.inference-cost-account.v1', accountId }),
            authorityGenerationHash: entryDoc.bindings.authorityGenerationHash,
            protocolHash: entryDoc.bindings.strategyProtocolHash,
            riskPolicy: policy,
            riskPolicyHash: testHash(policy),
          }
        : p,
    ),
  }
  const executionBuild = {
    sourceRevision: 'a'.repeat(40),
    imageRepository: 'registry.example.test/lab/bayn',
    imageDigest: `sha256:${sha256('image')}`,
  }
  const completedAt = new Date(Date.parse(holdObservedAt) + 5).toISOString()
  const witnessedAt = new Date(Date.parse(holdObservedAt) + 10).toISOString()
  const makePass = (sequence: number, receiptHash: string, completedAt: string, observation: Record<string, unknown>) =>
    Schema.decodeUnknownSync(ControllerPassEvidenceSchema)({
      controllerKey: identity.identityHash,
      planHash: registration.obligations.configuration.controllerPlanHash,
      epoch: 1,
      sequence,
      receiptHash,
      completedAt,
      observation: { ...observation, executionBuild },
    })
  const holdPass = makePass(1, testHash({ hold, sequence: 1 }), completedAt, {
    result: 'SUCCESS',
    outcome: 'RECOVERED',
    recoveryAction: 'WAITING',
    waitReason: 'JEV_POSITION_HELD',
    observedAt: new Date(Date.parse(holdObservedAt) + 2).toISOString(),
    positionHold: hold,
  })
  const protectionCompletedAt = new Date(Date.parse(protectionDecision.observedAt) + 1).toISOString()
  const protectionPass = makePass(
    2,
    testHash(protectionDecision),
    protectionCompletedAt,
    retainAutonomousCyclePassObservation({
      outcome: 'SUCCEEDED',
      observedAt: protectionCompletedAt,
      result: protectionDecision,
    }),
  )
  return {
    entry: { sessionDate: managed.snapshot.manifest.sessionDate, document: entryDoc } satisfies SourceDecision,
    holdPass,
    protectionPass,
    registration,
    witnessedAt,
    holdObservedAt,
  }
}

const makeCut = (
  registration: ScheduledEvaluation,
  decisions: readonly SourceDecision[],
  passes: readonly ControllerPassEvidence[],
  witnessedAtFor: (pass: ControllerPassEvidence) => string | undefined,
) => {
  const { cut: empty } = emptySourceCutFixture()
  const closeAt = registration.calendar.sessions.at(-1)!.closeAt
  return {
    ...empty,
    registrationHash: testHash(registration),
    runtimeConfigurationHash: registration.obligations.runtimeConfigurationHash,
    asOf: new Date(Date.parse(closeAt) + 120_000).toISOString(),
    financial: [],
    inference: [],
    decisions: [...decisions],
    controllerPasses: [...passes],
    durableObservations: passes.flatMap((pass) => {
      const witnessedAt = witnessedAtFor(pass)
      return witnessedAt === undefined
        ? []
        : [
            {
              kind: 'CONTROLLER' as const,
              sourceHash: pass.receiptHash,
              sourceAt: pass.completedAt,
              witnessedAt,
              correct: true,
            },
          ]
    }),
  }
}

describe('operational position-hold reliability assessment', () => {
  let fixture: Awaited<ReturnType<typeof buildHoldFixture>>

  beforeAll(async () => {
    fixture = await buildHoldFixture()
  })

  const bind = (
    decisions: readonly SourceDecision[],
    passes: readonly ControllerPassEvidence[] = [fixture.holdPass],
    witnessedAt = fixture.witnessedAt,
    registration: ScheduledEvaluation = fixture.registration,
  ) => {
    const cut = makeCut(registration, decisions, passes, () => witnessedAt)
    const bound = Result.getOrThrow(bindOperationalObligations(cut, registration, testHash(cut)))
    const decisionClass = Result.getOrThrow(measureReliability(bound.reliability)).classes.find(
      (row) => row.class === ObligationClass.Decision,
    )!
    return { bound, outcome: bound.reliability.completions[0]?.outcome, decisionClass }
  }

  test('valid hold completes while missing or hash-mismatched entry decisions fail', () => {
    const unrelated: SourceDecision = {
      sessionDate: fixture.entry.sessionDate,
      document: { ...fixture.entry.document, contentHash: sha256('other-decision') },
    }
    expect(
      Result.getOrThrow(positionHoldWork(fixture.holdPass, fixture.registration, fixture.entry, fixture.witnessedAt)),
    ).toEqual({ sourceAt: fixture.holdObservedAt, correct: true })
    expect(
      Result.getOrThrow(
        registeredControllerWork(fixture.holdPass, fixture.registration, fixture.entry, fixture.witnessedAt),
      ),
    ).toEqual({ sourceAt: fixture.holdObservedAt, completedAt: fixture.holdPass.completedAt, correct: true })
    for (const candidate of [undefined, unrelated] as const)
      expect(
        Result.getOrThrow(positionHoldWork(fixture.holdPass, fixture.registration, candidate, fixture.witnessedAt)),
      ).toEqual({ sourceAt: fixture.holdObservedAt, correct: false })

    const valid = bind([unrelated, fixture.entry])
    expect(valid.bound.reliability.completions).toHaveLength(1)
    expect(valid.bound.reliability.completions[0]).toMatchObject({
      outcome: ObligationOutcome.Correct,
      completedAt: fixture.witnessedAt,
    })
    expect(valid.decisionClass.correctOnTime).toBe('1')

    for (const decisions of [[], [unrelated]] as const) {
      const missing = bind(decisions)
      expect(missing.outcome).toBe(ObligationOutcome.Failed)
      expect(missing.decisionClass.correctOnTime).toBe('0')
    }
  })

  test('duplicate entry hashes preserve first-match semantics for foreign owners and altered exit plans', () => {
    const entryStrategy = fixture.entry.document.strategyDecision
    if (!isProtectedEntryTarget(entryStrategy)) throw new Error('Expected protected entry strategy')
    const withBindings = (patch: Partial<SourceDecision['document']['bindings']>): SourceDecision => ({
      ...fixture.entry,
      document: { ...fixture.entry.document, bindings: { ...fixture.entry.document.bindings, ...patch } },
    })
    const foreignEntries: SourceDecision[] = [
      withBindings({ accountId: 'foreign-account' }),
      withBindings({ authorityGenerationHash: sha256('foreign-gen') }),
      withBindings({ cycleId: sha256('foreign-cycle') }),
      { ...fixture.entry, sessionDate: Schema.decodeUnknownSync(IsoDateSchema)('2026-09-03') },
      {
        ...fixture.entry,
        document: {
          ...fixture.entry.document,
          strategyDecision: { ...entryStrategy, exitPolicy: { ...entryStrategy.exitPolicy, plans: {} } },
        },
      },
    ]
    for (const foreign of foreignEntries) {
      expect(bind([foreign]).outcome).toBe(ObligationOutcome.Failed)
      expect(bind([foreign, fixture.entry]).outcome).toBe(ObligationOutcome.Failed)
      expect(bind([fixture.entry, foreign]).outcome).toBe(ObligationOutcome.Correct)
    }
    const foreignController = {
      ...fixture.holdPass,
      controllerKey: sha256('foreign-controller'),
      receiptHash: sha256('foreign-receipt'),
    }
    expect(bind([fixture.entry], [foreignController]).outcome).toBe(ObligationOutcome.Failed)
  })

  test('wrong-clock holds fail and RETAINED_OPERATIONAL_V1 preserves historical build matching', () => {
    if (fixture.holdPass.observation.result !== 'SUCCESS' || fixture.holdPass.observation.positionHold === undefined)
      throw new Error('Expected position hold pass')
    const lateEntry: SourceDecision = {
      ...fixture.entry,
      document: {
        ...fixture.entry.document,
        createdAt: new Date(Date.parse(fixture.holdObservedAt) + 1).toISOString(),
      },
    }
    expect(bind([lateEntry]).outcome).toBe(ObligationOutcome.Failed)
    expect(
      bind([fixture.entry], [fixture.holdPass], fixture.holdPass.observation.positionHold.validUntil).outcome,
    ).toBe(ObligationOutcome.Failed)
    const shiftedRegistration: ScheduledEvaluation = {
      ...fixture.registration,
      calendar: {
        ...fixture.registration.calendar,
        sessions: fixture.registration.calendar.sessions.map((s) => ({
          ...s,
          openAt: new Date(Date.parse(fixture.holdObservedAt) + 60_000).toISOString(),
        })),
      },
    }
    expect(
      bind([fixture.entry], [fixture.holdPass], fixture.witnessedAt, shiftedRegistration).decisionClass.correctOnTime,
    ).toBe('0')

    const operationalAuth = operationalRegistrationFixture().policies[0].capitalAuthorization
    if (operationalAuth === undefined) throw new Error('Expected operational build lineage')
    const candidate = fixture.registration.policies.find((p) => p.policy === 'JEV')!
    const lineageRegistration: ScheduledEvaluation = {
      ...fixture.registration,
      policies: fixture.registration.policies.map((p) =>
        p.policy === 'JEV' ? { ...p, capitalAuthorization: operationalAuth } : p,
      ),
    }
    const foreignRepoPass: ControllerPassEvidence = {
      ...fixture.holdPass,
      receiptHash: testHash({ ...fixture.holdPass, foreignRepo: true }),
      observation: {
        ...fixture.holdPass.observation,
        executionBuild: {
          sourceRevision: candidate.sourceRevision,
          imageRepository: 'registry.example.test/foreign/bayn',
          imageDigest: `sha256:${candidate.imageDigest}`,
        },
      },
    }
    const cut = makeCut(lineageRegistration, [fixture.entry], [foreignRepoPass], () => fixture.witnessedAt)
    const cutHash = Result.getOrThrow(canonicalHashV1Result(cut))
    expect(
      Result.getOrThrow(bindOperationalObligations(cut, lineageRegistration, cutHash)).reliability.completions[0]
        ?.outcome,
    ).toBe(ObligationOutcome.Failed)
    expect(
      Result.getOrThrow(verifyRetainedOperationalV1Obligations(cut, lineageRegistration, cutHash)).reliability
        .completions[0]?.outcome,
    ).toBe(ObligationOutcome.Correct)
  })

  test('in-memory binder initializes the decision index once for witnessed holds and skips it for non-hold passes', () => {
    const decisionCount = 128
    const rawDecisions: SourceDecision[] = Array.from({ length: decisionCount }, (_, index) =>
      index === decisionCount - 1
        ? fixture.entry
        : {
            sessionDate: fixture.entry.sessionDate,
            document: { ...fixture.entry.document, contentHash: sha256(`filler-${index}`) },
          },
    )
    const runTracked = (
      passes: readonly ControllerPassEvidence[],
      witnessedAtFor: (pass: ControllerPassEvidence) => string | undefined,
    ) => {
      let elementReads = 0
      const tracked = new Proxy(rawDecisions, {
        get(target, prop, receiver) {
          if (typeof prop === 'string' && /^\d+$/.test(prop)) elementReads += 1
          return Reflect.get(target, prop, receiver)
        },
      })
      const cut = { ...makeCut(fixture.registration, rawDecisions, passes, witnessedAtFor), decisions: tracked }
      const bound = Result.getOrThrow(
        bindOperationalObligations(cut, fixture.registration, sha256(`tracked-${passes.length}`)),
      )
      return { bound, elementReads }
    }

    // Witnessed non-hold pass completes real work without building the hold index (1 * D for documentWork only).
    const nonHold = runTracked([fixture.protectionPass], (pass) => pass.completedAt)
    expect(nonHold.bound.reliability.completions).toHaveLength(1)
    expect(nonHold.bound.reliability.completions[0]?.outcome).toBe(ObligationOutcome.Correct)
    expect(nonHold.elementReads).toBe(decisionCount)

    // Unwitnessed position-hold pass also skips building the hold index.
    expect(runTracked([fixture.holdPass], () => undefined).elementReads).toBe(decisionCount)

    // 64 witnessed position-hold passes build the index once (1 * D) plus documentWork (1 * D) = 2 * D.
    const holdPasses = Array.from({ length: 64 }, (_, index) => ({
      ...fixture.holdPass,
      sequence: index + 1,
      receiptHash: sha256(`hold-pass-${index}`),
    }))
    const holds = runTracked(holdPasses, () => fixture.witnessedAt)
    expect(holds.bound.reliability.completions).toHaveLength(1)
    expect(holds.bound.reliability.completions[0]?.outcome).toBe(ObligationOutcome.Correct)
    expect(holds.elementReads).toBe(2 * decisionCount)
  })
})

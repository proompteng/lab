import { beforeAll, describe, expect, test } from 'bun:test'
import { Effect, Result, Schema } from 'effect'

import { BrokerEnvironment, BrokerProvider, makeBrokerIdentity } from '../broker/identity'
import { OrderSide } from '../execution/contracts'
import { canonicalHashV1Result, sha256 } from '../hash'
import { decideJevPositionHold } from '../jev/hold'
import { nativeJevFixture } from '../jev/native.test-support'
import { decodeJevPortfolio, JevPurpose } from '../jev/portfolio'
import { jevPricingQuery } from '../jev/runtime'
import { IntradaySnapshotPurpose } from '../market-data/intraday/model'
import { persistIntradayRecordRows } from '../market-data/intraday/verification'
import { IsoDateSchema } from '../schemas'
import { reconciledStateHash } from '../simulation-reconciliation/broker-model'
import { makeIntradayMomentumTestSnapshot } from '../strategy/intraday-momentum/test-support'
import { isProtectedEntryTarget } from '../strategy/runtime-decision'
import { streamingFixtureFromRaw } from '../testing/streaming-market-fixture'
import { qualificationCalendar } from './calendar'
import { makePersistenceDocumentFixture } from './decision-persistence.test-support'
import {
  ControllerPassEvidenceSchema,
  indexRetainedDecisions,
  positionHoldWork,
  type ControllerPassEvidence,
  type RetainedDecisionEvidence,
} from './decision-work'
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

type PositionHoldAssessmentFixture = {
  readonly entry: SourceDecision
  readonly pass: ControllerPassEvidence
  readonly registration: ScheduledEvaluation
  readonly witnessedAt: string
  readonly holdObservedAt: string
}

const buildPositionHoldAssessmentFixture = async (): Promise<PositionHoldAssessmentFixture> => {
  const accountId = 'jev-native-test'
  const entryDoc = await Effect.runPromise(makePersistenceDocumentFixture(accountId))
  const entryStrategy = entryDoc.strategyDecision
  if (!isProtectedEntryTarget(entryStrategy)) throw new Error('Expected protected entry target')
  const symbol = entryStrategy.selectedSymbols[0]
  if (symbol === undefined) throw new Error('Expected selected symbol')
  const plan = entryStrategy.exitPolicy.plans[symbol]
  if (plan === undefined) throw new Error('Expected funded exit plan')

  const entryObservedAt = entryStrategy.evidence.observation.observedAt
  const holdObservedAt = new Date(Date.parse(entryObservedAt) + 60_000).toISOString()
  const managed = nativeJevFixture(JevPurpose.Manage, holdObservedAt, accountId)
  if (managed.portfolio.purpose !== JevPurpose.Manage) throw new Error('Expected managed portfolio')

  const entryPriceMicros =
    'maximumEntryPriceMicros' in plan.levels
      ? BigInt(plan.levels.maximumEntryPriceMicros)
      : BigInt(plan.levels.minimumEntryPriceMicros)
  const stopMicros = BigInt(plan.levels.stopPriceMicros)
  const targetMicros = BigInt(plan.levels.profitLimitPriceMicros)
  const midPriceMicros = (stopMicros + targetMicros) / 2n
  const safePriceMicros =
    midPriceMicros > stopMicros && midPriceMicros < targetMicros ? midPriceMicros : entryPriceMicros
  const previous = managed.portfolio.brokerState
  const state = {
    ...previous,
    positions: previous.positions.map((position) => ({
      ...position,
      symbol,
      quantityAtoms: '5000000000',
      averageEntryPriceMicros: entryPriceMicros.toString(),
      costBasisMicros: (entryPriceMicros * 5n).toString(),
      marketPriceMicros: safePriceMicros.toString(),
      marketValueMicros: (safePriceMicros * 5n).toString(),
      unrealizedPnlMicros: ((safePriceMicros - entryPriceMicros) * 5n).toString(),
    })),
    orders: previous.orders.map((order) => ({ ...order, symbol, side: OrderSide.Buy })),
  }
  const stateHash = Result.getOrThrow(reconciledStateHash(state))
  const portfolio = Result.getOrThrow(
    decodeJevPortfolio({
      ...managed.portfolio,
      entryDecisionHash: entryDoc.contentHash,
      exitPolicy: entryStrategy.exitPolicy,
      entryFills: managed.portfolio.entryFills.map((fill) => ({
        ...fill,
        symbol,
        side: OrderSide.Buy,
        priceAtoms: (entryPriceMicros * 1000n).toString(),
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
  const bid = Number(safePriceMicros) / 1e6
  const snapshot = streamingFixtureFromRaw(
    {
      ...raw,
      quotes: raw.quotes.map((quote) => ({ ...quote, bidPrice: bid, askPrice: bid + 0.01 })),
    },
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
  const identity = Result.getOrThrow(
    makeBrokerIdentity({
      schemaVersion: 'bayn.broker-identity.v2',
      provider: BrokerProvider.Alpaca,
      environment: BrokerEnvironment.Sandbox,
      accountId,
    }),
  )
  const baseRegistration = registrationFixture()
  const session = Result.getOrThrow(qualificationCalendar(snapshot.manifest.calendar)).sessions[0]
  if (session === undefined) throw new Error('Expected registered session from snapshot calendar')
  const registration: ScheduledEvaluation = {
    ...baseRegistration,
    calendar: { ...baseRegistration.calendar, sessions: [session] },
    policies: baseRegistration.policies.map((policy) =>
      policy.policy === 'JEV'
        ? {
            ...policy,
            accountBindingHash: testHash({ schemaVersion: 'bayn.inference-cost-account.v1', accountId }),
            authorityGenerationHash: entryDoc.bindings.authorityGenerationHash,
            protocolHash: entryDoc.bindings.strategyProtocolHash,
            riskPolicy: { ...policy.riskPolicy, accountId },
          }
        : policy,
    ),
  }
  const completedAt = new Date(Date.parse(holdObservedAt) + 5).toISOString()
  const witnessedAt = new Date(Date.parse(holdObservedAt) + 10).toISOString()
  const pass = Schema.decodeUnknownSync(ControllerPassEvidenceSchema)({
    controllerKey: identity.identityHash,
    planHash: registration.obligations.configuration.controllerPlanHash,
    epoch: 1,
    sequence: 1,
    receiptHash: testHash({ hold, sequence: 1 }),
    completedAt,
    observation: {
      result: 'SUCCESS',
      outcome: 'RECOVERED',
      recoveryAction: 'WAITING',
      waitReason: 'JEV_POSITION_HELD',
      observedAt: new Date(Date.parse(holdObservedAt) + 2).toISOString(),
      positionHold: hold,
      executionBuild: {
        sourceRevision: 'a'.repeat(40),
        imageRepository: 'registry.example.test/lab/bayn',
        imageDigest: `sha256:${sha256('image')}`,
      },
    },
  })
  return {
    entry: { sessionDate: managed.snapshot.manifest.sessionDate, document: entryDoc },
    pass,
    registration,
    witnessedAt,
    holdObservedAt,
  }
}

const makeCut = (
  registration: ScheduledEvaluation,
  decisions: readonly SourceDecision[],
  passes: readonly ControllerPassEvidence[],
  witnessedAt: string,
  override?: {
    readonly asOf?: string
    readonly durableObservations?: readonly {
      readonly kind: 'CONTROLLER' | 'DECISION' | 'RECONCILIATION' | 'MUTATION' | 'BATCH'
      readonly sourceHash: string
      readonly sourceAt: string
      readonly witnessedAt: string
      readonly correct: boolean
    }[]
  },
) => {
  const { cut: empty } = emptySourceCutFixture()
  const closeAt = registration.calendar.sessions.at(-1)?.closeAt ?? witnessedAt
  return {
    ...empty,
    registrationHash: testHash(registration),
    runtimeConfigurationHash: registration.obligations.runtimeConfigurationHash,
    asOf: override?.asOf ?? new Date(Date.parse(closeAt) + 120_000).toISOString(),
    financial: [],
    inference: [],
    decisions: [...decisions],
    controllerPasses: [...passes],
    durableObservations:
      override?.durableObservations !== undefined
        ? [...override.durableObservations]
        : passes.map((pass) => ({
            kind: 'CONTROLLER' as const,
            sourceHash: pass.receiptHash,
            sourceAt: pass.completedAt,
            witnessedAt,
            correct: true,
          })),
  }
}

const bindHoldCompletion = (
  registration: ScheduledEvaluation,
  decisions: readonly SourceDecision[],
  passes: readonly ControllerPassEvidence[],
  witnessedAt: string,
  override?: Parameters<typeof makeCut>[4],
) => {
  const cut = makeCut(registration, decisions, passes, witnessedAt, override)
  const bound = Result.getOrThrow(bindOperationalObligations(cut, registration, testHash(cut)))
  const reliability = Result.getOrThrow(measureReliability(bound.reliability))
  const decisionClass = reliability.classes.find((row) => row.class === ObligationClass.Decision)
  if (decisionClass === undefined) throw new Error('Expected decision reliability class')
  return { bound, decisionClass }
}

describe('operational position-hold reliability assessment', () => {
  let fixture: PositionHoldAssessmentFixture

  beforeAll(async () => {
    fixture = await buildPositionHoldAssessmentFixture()
  })

  test('valid position hold completes its scheduled decision obligation and preserves exact indexed equivalence', () => {
    const filler: SourceDecision = {
      sessionDate: fixture.entry.sessionDate,
      document: { ...fixture.entry.document, contentHash: sha256('unrelated-retained-decision') },
    }
    const decisions = [filler, fixture.entry]
    const indexed = indexRetainedDecisions(decisions)

    expect(
      Result.getOrThrow(positionHoldWork(fixture.pass, fixture.registration, decisions, fixture.witnessedAt)),
    ).toEqual({
      sourceAt: fixture.holdObservedAt,
      correct: true,
    })
    expect(
      Result.getOrThrow(positionHoldWork(fixture.pass, fixture.registration, indexed, fixture.witnessedAt)),
    ).toEqual({
      sourceAt: fixture.holdObservedAt,
      correct: true,
    })
    expect(
      Result.getOrThrow(registeredControllerWork(fixture.pass, fixture.registration, indexed, fixture.witnessedAt)),
    ).toEqual(
      Result.getOrThrow(registeredControllerWork(fixture.pass, fixture.registration, decisions, fixture.witnessedAt)),
    )

    const { bound, decisionClass } = bindHoldCompletion(
      fixture.registration,
      decisions,
      [fixture.pass],
      fixture.witnessedAt,
    )
    expect(bound.reliability.completions).toHaveLength(1)
    expect(bound.reliability.completions[0]).toMatchObject({
      outcome: ObligationOutcome.Correct,
      completedAt: fixture.witnessedAt,
    })
    expect(decisionClass.correctOnTime).toBe('1')
  })

  test('missing entry decision and mis-keyed decision indexes fail the position-hold obligation', () => {
    const unrelated: SourceDecision = {
      sessionDate: fixture.entry.sessionDate,
      document: { ...fixture.entry.document, contentHash: sha256('other-decision') },
    }

    for (const decisions of [[], [unrelated]] as const) {
      const { bound, decisionClass } = bindHoldCompletion(
        fixture.registration,
        decisions,
        [fixture.pass],
        fixture.witnessedAt,
      )
      expect(bound.reliability.completions).toHaveLength(1)
      expect(bound.reliability.completions[0]?.outcome).toBe(ObligationOutcome.Failed)
      expect(decisionClass.correctOnTime).toBe('0')
    }

    if (fixture.pass.observation.result !== 'SUCCESS' || fixture.pass.observation.positionHold === undefined)
      throw new Error('Expected position hold pass')
    const miskeyed = new Map<string, RetainedDecisionEvidence>([
      [fixture.pass.observation.positionHold.entryDecisionHash, unrelated],
    ])
    expect(
      Result.getOrThrow(positionHoldWork(fixture.pass, fixture.registration, miskeyed, fixture.witnessedAt)),
    ).toEqual({
      sourceAt: fixture.holdObservedAt,
      correct: false,
    })
  })

  test('foreign owners, altered exit policy, and duplicate entry hashes preserve first-match semantics', () => {
    const entryStrategy = fixture.entry.document.strategyDecision
    if (!isProtectedEntryTarget(entryStrategy)) throw new Error('Expected protected entry strategy')
    const withoutStrategy = { ...fixture.entry.document }
    delete withoutStrategy.strategyDecision

    const foreignEntries: SourceDecision[] = [
      {
        ...fixture.entry,
        document: {
          ...fixture.entry.document,
          bindings: { ...fixture.entry.document.bindings, accountId: 'foreign-account' },
        },
      },
      {
        ...fixture.entry,
        document: {
          ...fixture.entry.document,
          bindings: { ...fixture.entry.document.bindings, authorityGenerationHash: sha256('foreign-generation') },
        },
      },
      {
        ...fixture.entry,
        document: {
          ...fixture.entry.document,
          bindings: { ...fixture.entry.document.bindings, cycleId: sha256('foreign-cycle') },
        },
      },
      {
        ...fixture.entry,
        sessionDate: Schema.decodeUnknownSync(IsoDateSchema)('2026-09-03'),
      },
      {
        ...fixture.entry,
        document: withoutStrategy,
      },
      {
        ...fixture.entry,
        document: {
          ...fixture.entry.document,
          strategyDecision: {
            ...entryStrategy,
            exitPolicy: { ...entryStrategy.exitPolicy, plans: {} },
          },
        },
      },
    ]

    for (const foreign of foreignEntries) {
      const single = bindHoldCompletion(fixture.registration, [foreign], [fixture.pass], fixture.witnessedAt)
      expect(single.bound.reliability.completions[0]?.outcome).toBe(ObligationOutcome.Failed)
      expect(single.decisionClass.correctOnTime).toBe('0')

      // Duplicate contentHash with foreign row first: first-match semantics must keep the failure.
      const foreignFirst = bindHoldCompletion(
        fixture.registration,
        [foreign, fixture.entry],
        [fixture.pass],
        fixture.witnessedAt,
      )
      expect(foreignFirst.bound.reliability.completions[0]?.outcome).toBe(ObligationOutcome.Failed)
      expect(foreignFirst.decisionClass.correctOnTime).toBe('0')
      expect(
        Result.getOrThrow(
          positionHoldWork(
            fixture.pass,
            fixture.registration,
            indexRetainedDecisions([foreign, fixture.entry]),
            fixture.witnessedAt,
          ),
        ),
      ).toEqual(
        Result.getOrThrow(
          positionHoldWork(fixture.pass, fixture.registration, [foreign, fixture.entry], fixture.witnessedAt),
        ),
      )

      // Duplicate contentHash with valid row first: first-match semantics must preserve the valid entry.
      const validFirst = bindHoldCompletion(
        fixture.registration,
        [fixture.entry, foreign],
        [fixture.pass],
        fixture.witnessedAt,
      )
      expect(validFirst.bound.reliability.completions[0]?.outcome).toBe(ObligationOutcome.Correct)
      expect(validFirst.decisionClass.correctOnTime).toBe('1')
      expect(
        Result.getOrThrow(
          positionHoldWork(
            fixture.pass,
            fixture.registration,
            indexRetainedDecisions([fixture.entry, foreign]),
            fixture.witnessedAt,
          ),
        ),
      ).toEqual(
        Result.getOrThrow(
          positionHoldWork(fixture.pass, fixture.registration, [fixture.entry, foreign], fixture.witnessedAt),
        ),
      )
    }

    const foreignControllerPass: ControllerPassEvidence = {
      ...fixture.pass,
      controllerKey: sha256('foreign-controller'),
      receiptHash: sha256('foreign-controller-receipt'),
    }
    const foreignController = bindHoldCompletion(
      fixture.registration,
      [fixture.entry],
      [foreignControllerPass],
      fixture.witnessedAt,
    )
    expect(foreignController.bound.reliability.completions[0]?.outcome).toBe(ObligationOutcome.Failed)
    expect(foreignController.decisionClass.correctOnTime).toBe('0')
  })

  test('wrong-clock entry, pass, expiry, and session timestamps fail through bindOperationalObligations', () => {
    if (fixture.pass.observation.result !== 'SUCCESS' || fixture.pass.observation.positionHold === undefined)
      throw new Error('Expected position hold pass')
    const hold = fixture.pass.observation.positionHold

    // Entry created after hold observation
    const entryCreatedLater: SourceDecision = {
      ...fixture.entry,
      document: {
        ...fixture.entry.document,
        createdAt: new Date(Date.parse(fixture.holdObservedAt) + 1).toISOString(),
      },
    }
    expect(
      bindHoldCompletion(fixture.registration, [entryCreatedLater], [fixture.pass], fixture.witnessedAt).bound
        .reliability.completions[0]?.outcome,
    ).toBe(ObligationOutcome.Failed)

    // Pass observed before hold evidence observed
    const passObservedEarly: ControllerPassEvidence = {
      ...fixture.pass,
      observation: {
        ...fixture.pass.observation,
        observedAt: new Date(Date.parse(fixture.holdObservedAt) - 1).toISOString(),
      },
    }
    expect(
      bindHoldCompletion(fixture.registration, [fixture.entry], [passObservedEarly], fixture.witnessedAt).bound
        .reliability.completions[0]?.outcome,
    ).toBe(ObligationOutcome.Failed)

    // Pass completed before pass observed
    const passCompletedEarly: ControllerPassEvidence = {
      ...fixture.pass,
      completedAt: new Date(Date.parse(fixture.pass.observation.observedAt) - 1).toISOString(),
    }
    expect(
      bindHoldCompletion(fixture.registration, [fixture.entry], [passCompletedEarly], fixture.witnessedAt).bound
        .reliability.completions[0]?.outcome,
    ).toBe(ObligationOutcome.Failed)

    // Durable witness before pass completion
    const witnessedEarly = new Date(Date.parse(fixture.pass.completedAt) - 1).toISOString()
    expect(
      bindHoldCompletion(fixture.registration, [fixture.entry], [fixture.pass], witnessedEarly).bound.reliability
        .completions[0]?.outcome,
    ).toBe(ObligationOutcome.Failed)

    // Durable witness at or after hold expiry (must be strictly before validUntil)
    for (const expiredWitness of [hold.validUntil, new Date(Date.parse(hold.validUntil) + 1).toISOString()]) {
      expect(
        bindHoldCompletion(fixture.registration, [fixture.entry], [fixture.pass], expiredWitness).bound.reliability
          .completions[0]?.outcome,
      ).toBe(ObligationOutcome.Failed)
    }

    // Hold evidence outside the registered session window
    const shiftedRegistration: ScheduledEvaluation = {
      ...fixture.registration,
      calendar: {
        ...fixture.registration.calendar,
        sessions: fixture.registration.calendar.sessions.map((session) => ({
          ...session,
          openAt: new Date(Date.parse(fixture.holdObservedAt) + 60_000).toISOString(),
        })),
      },
    }
    expect(
      Result.getOrThrow(
        positionHoldWork(
          fixture.pass,
          shiftedRegistration,
          indexRetainedDecisions([fixture.entry]),
          fixture.witnessedAt,
        ),
      )?.correct,
    ).toBe(false)
    expect(
      bindHoldCompletion(shiftedRegistration, [fixture.entry], [fixture.pass], fixture.witnessedAt).decisionClass
        .correctOnTime,
    ).toBe('0')
  })

  test('retained operational v1 build-binding policy preserves historical position-hold proof', () => {
    if (fixture.pass.observation.result !== 'SUCCESS') throw new Error('Expected successful observation')
    const candidate = fixture.registration.policies.find((policy) => policy.policy === 'JEV')
    const operationalAuth = operationalRegistrationFixture().policies[0].capitalAuthorization
    if (candidate === undefined || operationalAuth === undefined)
      throw new Error('Expected candidate policy and build lineage')
    const registrationWithLineage: ScheduledEvaluation = {
      ...fixture.registration,
      policies: fixture.registration.policies.map((policy) =>
        policy.policy === 'JEV' ? { ...policy, capitalAuthorization: operationalAuth } : policy,
      ),
    }
    const foreignRepoPass: ControllerPassEvidence = {
      ...fixture.pass,
      receiptHash: testHash({ ...fixture.pass, foreignRepo: true }),
      observation: {
        ...fixture.pass.observation,
        executionBuild: {
          sourceRevision: candidate.sourceRevision,
          imageRepository: 'registry.example.test/foreign/bayn',
          imageDigest: `sha256:${candidate.imageDigest}`,
        },
      },
    }
    const cut = makeCut(registrationWithLineage, [fixture.entry], [foreignRepoPass], fixture.witnessedAt)
    const cutHash = Result.getOrThrow(canonicalHashV1Result(cut))

    const current = Result.getOrThrow(bindOperationalObligations(cut, registrationWithLineage, cutHash))
    const historical = Result.getOrThrow(verifyRetainedOperationalV1Obligations(cut, registrationWithLineage, cutHash))
    expect(current.reliability.completions[0]?.outcome).toBe(ObligationOutcome.Failed)
    expect(historical.reliability.completions[0]?.outcome).toBe(ObligationOutcome.Correct)
  })

  test('bindOperationalObligations indexes retained decisions once regardless of position-hold pass count', () => {
    const decisionCount = 128
    const holdPassCount = 64
    const rawDecisions: SourceDecision[] = Array.from({ length: decisionCount }, (_, index) =>
      index === decisionCount - 1
        ? fixture.entry
        : {
            sessionDate: fixture.entry.sessionDate,
            document: { ...fixture.entry.document, contentHash: sha256(`filler-decision-${index}`) },
          },
    )
    const passes: ControllerPassEvidence[] = Array.from({ length: holdPassCount }, (_, index) => ({
      ...fixture.pass,
      sequence: index + 1,
      receiptHash: sha256(`hold-pass-${index}`),
    }))

    let elementReads = 0
    const trackedDecisions = new Proxy(rawDecisions, {
      get(target, prop, receiver) {
        if (typeof prop === 'string' && /^\d+$/.test(prop)) elementReads += 1
        return Reflect.get(target, prop, receiver)
      },
    })
    const cut = makeCut(fixture.registration, rawDecisions, passes, fixture.witnessedAt)
    const trackedCut = { ...cut, decisions: trackedDecisions }
    const bound = Result.getOrThrow(bindOperationalObligations(trackedCut, fixture.registration, sha256('tracked-cut')))
    expect(bound.reliability.completions).toHaveLength(1)
    expect(bound.reliability.completions[0]?.outcome).toBe(ObligationOutcome.Correct)
    // One linear pass to build the hold decision index + one linear pass for documentWork = 2 * D (never P * D).
    expect(elementReads).toBe(2 * decisionCount)

    // With no witnessed controller passes, the hold decision index is not even constructed.
    elementReads = 0
    const unwitnessedCut = { ...trackedCut, durableObservations: [] }
    Result.getOrThrow(bindOperationalObligations(unwitnessedCut, fixture.registration, sha256('unwitnessed-cut')))
    expect(elementReads).toBe(decisionCount)
  })
})

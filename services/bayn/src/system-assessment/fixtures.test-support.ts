import {
  HistoricalJevProtocolSchema,
  retainedJevProtocolV39Document,
  RetainedJevProtocolV35Schema,
  RetainedJevProtocolV38Schema,
} from '../jev/protocol'
import { retainedIntradayExecutionModel } from '../strategy/intraday-market'
import {
  frozenDeployedControlIdentity,
  frozenControlOrigin,
  frozenControlPrompts,
  frozenControlContinuation,
} from './frozen-control-identity'
import { prepareInferenceRateCard } from '../inference-costs'
import { MarketCalendarObservationSchema } from '../broker/alpaca/model'
import { Result, Schema } from 'effect'
import {
  makeRepeatedMomentumPolicy,
  repeatedMomentumStrategyIdentity,
  repeatedMomentumPromptsHash,
} from '../strategy/repeated-momentum/policy'
import {
  entryAblationStrategyIdentity,
  makeEntryAblationPolicy,
  historicalAblationQuestionPolicyHash,
} from '../jev/entry-ablation-policy'
import { IsoDateSchema } from '../schemas'
import { canonicalHashV1Result, sha256 } from '../hash'
import {
  jevAcceptanceProtocolHash,
  JevResearchPolicy,
  retainedJevResearchPolicies,
  JevAcceptanceVersion,
  usesLegacyAcceptance,
} from '../jev/acceptance'
import { OperatingCostCategory, OperatingCostCoverage } from '../operating-costs'
import { ObligationClass, ObligationOutcome } from './reliability'
import { isNativeSystemRegistration, systemQualificationPolicyHash, type SystemRegistration } from './policy'
import type { SessionEvidence } from './session'
import type { SystemAssessmentInputSchema } from './assessment'
import { DecisionRealismSchema, ExecutionEvidenceKind, FillRealismSchema } from './realism'
import { OrderSide } from '../execution/contracts'
import { registeredSchedule } from './schedule'
import { CashFlowEvidenceSchema } from './cash-flows'
import { withProviderSessions } from '../testing/market-calendar-fixture'
import { defaultJevProtocolDocument, decodeChartJevProtocol, usesJevOnlyInference } from '../jev/protocol'
import { qualificationDeadlines } from './configuration'
import { systemLatencyStressProtocolHash } from './latency-protocol'
import { replayRateCardFixture } from '../testing/inference-rate-card.test-support'
import { MarketKind } from '../instruments'
import { costAttributionRule } from './cost-attribution'
import { makeExecutionRiskPolicy } from '../execution/risk-policy'

export const testHash = (value: unknown) => Result.getOrThrow(canonicalHashV1Result(value))

export const registeredRiskFixture = (accountId: string, universe = defaultJevProtocolDocument.universe) => {
  const riskPolicy = Result.getOrThrow(makeExecutionRiskPolicy(accountId, universe))
  return {
    accountBindingHash: testHash({ schemaVersion: 'bayn.inference-cost-account.v1', accountId }),
    riskPolicyHash: testHash(riskPolicy),
    riskPolicy,
  }
}

export const activeEvaluationSessions = (now: number, sessionCount = 20) => {
  const day = 86_400_000
  const requestedOpen = now + 1500
  const opens = Math.min(requestedOpen, (Math.floor(requestedOpen / day) + 1) * day - 2)
  const sessions = Array.from({ length: sessionCount }, (_, index) => {
    const requested = opens + index * day
    const lastMillisecond = (Math.floor(requested / day) + 1) * day - 1
    const open = index === 0 ? requested : Math.min(requested, lastMillisecond - 120_000)
    const openAt = new Date(open).toISOString()
    return {
      sessionDate: Schema.decodeUnknownSync(IsoDateSchema)(openAt.slice(0, 10)),
      openAt,
      closeAt: new Date(Math.min(open + 120_000, lastMillisecond)).toISOString(),
    }
  })
  return { opens, sessions }
}

export const calendarFixture = (registration: SystemRegistration) => {
  if (
    registration.schemaVersion === 'bayn.system-registration.v5' ||
    registration.schemaVersion === 'bayn.system-registration.v6' ||
    registration.schemaVersion === 'bayn.system-registration.v7'
  )
    return registration.calendar.marketCalendar
  const material = withProviderSessions({
    schemaVersion: 'bayn.alpaca-market-calendar-observation.v2' as const,
    source: 'alpaca-v2-calendar' as const,
    timeZone: 'UTC' as const,
    requestedRange: {
      start: registration.calendar.sessions[0]?.sessionDate ?? '2026-11-02',
      end: registration.calendar.sessions.at(-1)?.sessionDate ?? '2026-11-27',
    },
    sessions: registration.calendar.sessions.map((s) => ({
      date: s.sessionDate,
      openAt: s.openAt,
      closeAt: s.closeAt,
    })),
  })
  return { ...material, normalizedResponseHash: testHash(material) }
}

type RetainedRegistration = Exclude<
  SystemRegistration,
  { schemaVersion: 'bayn.system-registration.v5' | 'bayn.system-registration.v6' | 'bayn.system-registration.v7' }
>

const baseRegistrationFixture = (
  sessionCount: number,
  protocol: typeof HistoricalJevProtocolSchema.Type,
): RetainedRegistration => {
  const ablationIdentity = Result.getOrThrow(
    entryAblationStrategyIdentity(
      makeEntryAblationPolicy(protocol, Result.getOrThrow(historicalAblationQuestionPolicyHash(protocol))),
    ),
  )
  const momentumIdentity = Result.getOrThrow(repeatedMomentumStrategyIdentity(makeRepeatedMomentumPolicy(protocol)))
  return {
    schemaVersion: 'bayn.system-registration.v4',
    allocationMicros: '100000000000',
    statisticalPlan: {
      method: 'CONDITIONAL_HOEFFDING_V1',
      meanModel: 'DETERMINISTIC_CONDITIONAL_SESSION_MEANS',
      supports: [],
    },
    program: 'BAYN_SYSTEM_QUALIFICATION',
    environment: 'PAPER',
    policyHash: Result.getOrThrow(systemQualificationPolicyHash()),
    acceptanceProtocolHash: Result.getOrThrow(jevAcceptanceProtocolHash()),
    attemptIndex: 1,
    priorAttemptHash: sha256('reviewed prior attempt history'),
    registeredAt: '2026-10-30T12:00:00.000Z',
    calendar: {
      referenceMarket: 'US_EQUITIES',
      tradingMarkets: protocol.marketProfiles.map((profile) => profile.market),
      operatingHours: 'REGULAR_SESSION',
      sourceHash: sha256('synthetic calendar'),
      sessions: Array.from({ length: sessionCount }, (_, i) => {
        const day = Schema.decodeUnknownSync(IsoDateSchema)(
          new Date(Date.UTC(2026, 10, 2 + i + Math.floor(i / 5) * 2)).toISOString().slice(0, 10),
        )
        return { sessionDate: day, openAt: `${day}T14:30:00.000Z`, closeAt: `${day}T14:32:00.000Z` }
      }),
    },
    policies: retainedJevResearchPolicies.map((policy) => ({
      policy,
      ...registeredRiskFixture(`${policy}:account`, protocol.universe),
      authorityGenerationHash: sha256(`${policy}:generation`),
      sourceRevision: 'a'.repeat(40),
      imageDigest: sha256('image'),
      strategyHash: sha256(policy),
      protocolHash: sha256(`${policy}:protocol`),
      parametersHash: policy === JevResearchPolicy.Candidate ? testHash(protocol) : sha256(`${policy}:parameters`),
      promptsHash: sha256(`${policy}:prompts`),
      continuationAndExitsHash: sha256(`${policy}:exit`),
      costAllocationRuleHash: testHash(costAttributionRule),
      inferenceRateCard: {
        schemaVersion: 'bayn.inference-rate-card.v1',
        rates: replayRateCardFixture({
          jev: { inputMicrosPerMillionTokens: '42000', outputMicrosPerMillionTokens: '0' },
          chart: {
            inputMicrosPerMillionTokens: '1',
            outputMicrosPerMillionTokens: '0',
            cachedInputMicrosPerMillionTokens: '0',
            cacheWriteInputMicrosPerMillionTokens: '0',
          },
        })
          .rates.map((rate) => (rate.provider === 'typesafe' ? { ...rate, model: protocol.model } : rate))
          .filter((rate) =>
            usesJevOnlyInference(protocol)
              ? (policy === JevResearchPolicy.Candidate || policy === JevResearchPolicy.Ablation) &&
                rate.provider === 'typesafe'
              : policy === JevResearchPolicy.Candidate ||
                (policy === JevResearchPolicy.Ablation && rate.provider === 'openai'),
          ),
      },
      executionModelHash: sha256(`${policy}:execution`),
      ...(policy === JevResearchPolicy.Momentum
        ? {
            strategyHash: momentumIdentity.strategy.behaviorHash,
            parametersHash: momentumIdentity.strategy.parameterHash,
            protocolHash: momentumIdentity.protocolHash,
            promptsHash: Result.getOrThrow(repeatedMomentumPromptsHash()),
            executionModelHash: testHash(protocol.executionModel),
          }
        : {}),
      ...(policy === JevResearchPolicy.Ablation
        ? {
            strategyHash: ablationIdentity.strategy.behaviorHash,
            parametersHash: ablationIdentity.strategy.parameterHash,
            protocolHash: ablationIdentity.protocolHash,
            promptsHash: Result.getOrThrow(historicalAblationQuestionPolicyHash(protocol)),
            executionModelHash: testHash(protocol.executionModel),
          }
        : {}),
      ...(policy === JevResearchPolicy.Deployed
        ? {
            ...frozenDeployedControlIdentity,
            executionModelHash: frozenControlOrigin.executionModelHash,
            promptsHash: testHash(frozenControlPrompts),
            continuationAndExitsHash: testHash(frozenControlContinuation),
          }
        : {}),
    })),
    costAllocationPlans: [],
    obligations: {
      configuration: {
        schemaVersion: 'bayn.qualification-runtime.v1',
        controllerPlanHash: sha256('controller plan'),
        cyclePollIntervalMs: 60000,
        operationTimeoutMs: 30000,
        reconciliationIntervalMs: 60000,
        reconciliationStaleThresholdMs: 180001,
        unknownMutationThresholdMs: 120000,
        protocol,
      },
      decisionScheduleHash: sha256('decisions'),
      reconciliationScheduleHash: sha256('reconciliations'),
      decisionIntervalMs: 60000,
      decisionWindowMs: 30000,
      reconciliationIntervalMs: 60000,
      reconciliationFreshnessMs: 30000,
      mutationDeadlineMs: 30000,
      recoveryDeadlineMs: 120000,
      runtimeConfigurationHash: sha256('configuration'),
    },
    latencyReplayExecutionModelHash: sha256('shared latency execution model'),
    latencyStressProtocolHash: Result.getOrThrow(systemLatencyStressProtocolHash()),
    statisticalAssumptions: [
      'Synthetic fixture only: sessions are exchangeable under the registered two-session blocks; no live performance claim.',
    ],
  }
}

export const withRegistrationCommitments = <R extends SystemRegistration>(registration: R): R => {
  const derived = {
    ...registration,
    ...('statisticalPlan' in registration
      ? {
          statisticalPlan: {
            ...registration.statisticalPlan,
            supports: registration.policies.map(
              (definition) =>
                registration.statisticalPlan.supports.find((support) => support.policy === definition.policy) ?? {
                  policy: definition.policy,
                  lowerMicros: '-5000000000',
                  upperMicros: '5000000000',
                  sourceHash: testHash('prospectively assumed synthetic support'),
                  assumption:
                    'Synthetic bounded-support test process; no claim that broker loss limits guarantee this support.',
                },
            ),
          },
        }
      : {}),
    costAllocationPlans: registration.policies.flatMap((definition) =>
      registration.calendar.sessions.flatMap((session) =>
        Object.values(OperatingCostCategory).map((category) => ({
          provider: `${definition.policy}:synthetic fixture`,
          category,
          serviceStartDate: session.sessionDate,
          serviceEndDateExclusive: Schema.decodeUnknownSync(IsoDateSchema)(
            new Date(Date.parse(session.sessionDate) + 86400000).toISOString().slice(0, 10),
          ),
          basisSourceHash: testHash({
            syntheticCostBasis: definition.accountBindingHash,
            category,
            sessionDate: session.sessionDate,
          }),
          weights: [
            { accountBindingHash: definition.accountBindingHash, sessionDate: session.sessionDate, weight: '1' },
          ],
        })),
      ),
    ),
    obligations: {
      ...registration.obligations,
      ...Result.getOrThrow(qualificationDeadlines(registration.obligations.configuration)),
    },
  }
  const schedule = Result.getOrThrow(registeredSchedule(derived))
  const decisions = schedule.find((o) => o.class === ObligationClass.Decision)
  const reconciliations = schedule.find((o) => o.class === ObligationClass.Reconciliation)
  if (decisions === undefined || reconciliations === undefined) throw new Error('Missing fixture schedule')
  return {
    ...derived,
    obligations: {
      ...derived.obligations,
      decisionScheduleHash: decisions.scheduleEvidenceHash,
      reconciliationScheduleHash: reconciliations.scheduleEvidenceHash,
    },
  }
}

export const registrationFixture = (
  registeredAt?: string,
  sessionCount = 20,
  version = JevAcceptanceVersion.Current,
  protocolDocument: unknown = defaultJevProtocolDocument,
): RetainedRegistration => {
  const protocol =
    version === JevAcceptanceVersion.Current
      ? Result.getOrThrow(decodeChartJevProtocol(protocolDocument))
      : version === JevAcceptanceVersion.RetainedV5
        ? Result.getOrThrow(
            Schema.decodeUnknownResult(RetainedJevProtocolV38Schema)({
              ...retainedJevProtocolV39Document,
              schemaVersion: 'bayn.jev.protocol.v38',
            }),
          )
        : Result.getOrThrow(
            Schema.decodeUnknownResult(RetainedJevProtocolV35Schema)({
              ...retainedJevProtocolV39Document,
              schemaVersion: 'bayn.jev.protocol.v35',
              inputDefinition: 'bayn.jev-entry-state.v23',
              entrySignalPolicy: 'openai-decisions-then-jev' as const,
              entryQuestionPolicyHash: 'f8972e59e7e09fa67aecc97b57e66d62d0aa4eabdad55fca16d785e50ae44325',
              executionModel: retainedIntradayExecutionModel,
            }),
          )
  let registration = baseRegistrationFixture(sessionCount, protocol)
  if (registeredAt !== undefined) {
    const firstMonday = new Date(registeredAt)
    firstMonday.setUTCDate(firstMonday.getUTCDate() + ((8 - firstMonday.getUTCDay()) % 7 || 7))
    firstMonday.setUTCHours(0, 0, 0, 0)
    registration = {
      ...registration,
      registeredAt,
      calendar: {
        ...registration.calendar,
        sessions: registration.calendar.sessions.map((session, index) => {
          const sessionDate = Schema.decodeUnknownSync(IsoDateSchema)(
            new Date(firstMonday.getTime() + (index + Math.floor(index / 5) * 2) * 86400000).toISOString().slice(0, 10),
          )
          return {
            sessionDate,
            openAt: sessionDate + session.openAt.slice(10),
            closeAt: sessionDate + session.closeAt.slice(10),
          }
        }),
      },
    }
  }
  const finalSession = registration.calendar.sessions.at(-1)
  if (finalSession === undefined) throw new Error('Missing fixture session')
  registration = {
    ...registration,
    policies: registration.policies.map((policy) => ({
      ...policy,
      inferenceRateCard: {
        ...policy.inferenceRateCard,
        rates: policy.inferenceRateCard.rates.map((rate) => ({
          ...rate,
          effectiveFrom: registration.registeredAt,
          effectiveUntil: new Date(Date.parse(finalSession.closeAt) + 86400000).toISOString(),
        })),
      },
    })),
  }
  if (registration.schemaVersion !== 'bayn.system-registration.v4')
    throw new Error('Expected current fixture construction')
  if (version !== JevAcceptanceVersion.Current) {
    const { statisticalPlan: _statistics, ...retained } = registration
    if (usesLegacyAcceptance(version)) {
      const { allocationMicros: _allocation, ...legacy } = retained
      registration = { ...legacy, schemaVersion: 'bayn.system-registration.v2' }
    } else
      registration = {
        ...retained,
        schemaVersion: 'bayn.system-registration.v3',
        bootstrap: { blockLengthSessions: Math.min(2, sessionCount), replicates: 10000, seed: 20260921 },
      }
  }
  return withRegistrationCommitments({
    ...registration,
    policyHash: Result.getOrThrow(systemQualificationPolicyHash(version)),
    acceptanceProtocolHash: Result.getOrThrow(jevAcceptanceProtocolHash(version)),
    calendar: { ...registration.calendar, sourceHash: testHash(calendarFixture(registration)) },
  })
}

export const nativeRegistrationFixture = (
  registration: RetainedRegistration,
  calendarObservation: unknown = calendarFixture(registration),
) => {
  if (registration.schemaVersion !== 'bayn.system-registration.v4') throw new Error('Expected conditional fixture')
  const marketCalendar = Schema.decodeUnknownSync(MarketCalendarObservationSchema)(calendarObservation)
  const candidate = registration.policies.find((policy) => policy.policy === JevResearchPolicy.Candidate)
  if (candidate === undefined) throw new Error('Expected native candidate')
  const accountId = 'INCUMBENT_JEV:account'
  const riskPolicy = { ...candidate.riskPolicy, accountId }
  const incumbent = {
    ...candidate,
    policy: JevResearchPolicy.Incumbent,
    riskPolicy,
    riskPolicyHash: testHash(riskPolicy),
    accountBindingHash: testHash({ schemaVersion: 'bayn.inference-cost-account.v1', accountId }),
    authorityGenerationHash: sha256('INCUMBENT_JEV:generation'),
    sourceRevision: 'c'.repeat(40),
    imageDigest: sha256('incumbent image'),
  }
  return withRegistrationCommitments({
    ...registration,
    schemaVersion: 'bayn.system-registration.v5',
    policies: [...registration.policies.filter((policy) => policy.policy !== JevResearchPolicy.Momentum), incumbent],
    policyHash: Result.getOrThrow(systemQualificationPolicyHash(JevAcceptanceVersion.Current, 'NATIVE')),
    calendar: {
      ...registration.calendar,
      operatingHours: 'NATIVE',
      sourceHash: testHash(marketCalendar),
      marketCalendar,
      sessions: marketCalendar.sessions.map(({ date, openAt, closeAt }) => ({ sessionDate: date, openAt, closeAt })),
    },
    obligations: {
      ...registration.obligations,
      configuration: { ...registration.obligations.configuration, entryMarkets: [MarketKind.Equity] },
    },
  })
}

const buildAssessmentFixture = <Registration extends SystemRegistration>(registration: Registration) => {
  const asOf = new Date(
    Math.max(
      Date.parse('2026-12-01T00:00:00.000Z'),
      Date.parse(registration.calendar.sessions.at(-1)?.closeAt ?? '') + 1,
    ),
  ).toISOString()
  const verifiedSources = new Set<string>()
  const source = (hash: string) => {
    verifiedSources.add(hash)
    return hash
  }
  const registrationHash = source(testHash(registration))
  source(registration.calendar.sourceHash)
  source(registration.latencyStressProtocolHash)
  source(registration.latencyReplayExecutionModelHash)
  for (const plan of registration.costAllocationPlans) source(plan.basisSourceHash)
  if ('statisticalPlan' in registration)
    for (const support of registration.statisticalPlan.supports) source(support.sourceHash)
  for (const hash of [
    registration.obligations.decisionScheduleHash,
    registration.obligations.reconciliationScheduleHash,
    registration.obligations.runtimeConfigurationHash,
  ])
    source(hash)
  const policies = registration.policies.map((definition) => {
    for (const hash of [
      definition.imageDigest,
      definition.strategyHash,
      definition.protocolHash,
      definition.parametersHash,
      definition.promptsHash,
      definition.continuationAndExitsHash,
      definition.costAllocationRuleHash,
      definition.executionModelHash,
      definition.riskPolicyHash,
    ])
      source(hash)
    const net = definition.policy === JevResearchPolicy.Candidate ? 1_000_000_000n : 100_000_000n
    const cost = 15_000_000n
    const sessions: SessionEvidence[] = registration.calendar.sessions.map((calendar, i) => {
      const identity = `${definition.policy}:${calendar.sessionDate}`
      const financialHash = source(sha256(`${identity}:financial`))
      const sourceHash = source(sha256(`${identity}:costs`))
      const inferenceEvidence = {
        schemaVersion: 'bayn.inference-cost-evidence.v2',
        accountBindingHash: definition.accountBindingHash,
        sessionDate: calendar.sessionDate,
        asOf,
        requests: [],
      }
      const inferenceRateCard = definition.inferenceRateCard
      source(testHash(inferenceEvidence))
      source(Result.getOrThrow(prepareInferenceRateCard(inferenceRateCard)).rateCardHash)
      const opening = 100_000_000_000n + BigInt(i) * net
      const physicalOpening = isNativeSystemRegistration(registration)
        ? BigInt(registration.allocationMicros) + BigInt(i) * (net + cost)
        : opening
      const cashFlows = Schema.decodeUnknownSync(CashFlowEvidenceSchema)({
        schemaVersion: 'bayn.system-cash-flow-evidence.v1',
        accountBindingHash: definition.accountBindingHash,
        sessionDate: calendar.sessionDate,
        asOf,
        coverage: 'COMPLETE',
        movements: [],
      })
      source(testHash(cashFlows))
      return {
        sessionDate: calendar.sessionDate,
        definitionHash: testHash(definition),
        cashFlows,
        financial: {
          sourceHash: financialHash,
          grossRealizedPnlMicros: (net + cost + 5_000_000n).toString(),
          executionCostMicros: '5000000',
          cashSettlementRoundingMicros: '0',
          openingUnrealizedPnlMicros: '0',
          closingUnrealizedPnlMicros: '0',
          cashInventory: {
            openingEquityMicros: physicalOpening.toString(),
            closingEquityMicros: (physicalOpening + net + cost).toString(),
            netExternalFlowsMicros: '0',
            passiveCashYieldMicros: '0',
            operatingCostsPaidFromAccountMicros: '0',
          },
          openingPositionCount: 0,
          closingPositionCount: 0,
          unsettledFillCount: 0,
          uncertainMutationCount: 0,
          completedEpisodes: 10,
          filledNotionalMicros: (100_000_000_000n + net + cost + 5_000_000n).toString(),
          decisionIds: [sha256(`${identity}:decision`)],
          fillIds: Array.from({ length: 20 }, (_, leg) => sha256(`${identity}:fill:${leg}`)),
        },
        inferenceEvidence,
        inferenceRateCard,
        operatingCosts: {
          schemaVersion: 'bayn.operating-cost-evidence.v1',
          accountBindingHash: definition.accountBindingHash,
          sessionDate: calendar.sessionDate,
          asOf,
          currency: 'USD',
          trading: { netPnlAfterExecutionFeesMicros: (net + cost).toString(), sourceHash: financialHash },
          coverage: Object.values(OperatingCostCategory).map((category) => ({
            category,
            status: OperatingCostCoverage.Complete,
            sourceHash,
          })),
          consumption: [
            {
              provider: `${definition.policy}:synthetic fixture`,
              documentId: sha256(`${identity}:invoice`),
              lineId: '1',
              sourceHash,
              category: OperatingCostCategory.Research,
              serviceStartDate: calendar.sessionDate,
              serviceEndDateExclusive: Schema.decodeUnknownSync(IsoDateSchema)(
                new Date(Date.parse(calendar.sessionDate) + 86_400_000).toISOString().slice(0, 10),
              ),
              grossAmountMicros: cost.toString(),
              credits: [],
              allocations: [
                {
                  accountBindingHash: definition.accountBindingHash,
                  sessionDate: calendar.sessionDate,
                  amountMicros: cost.toString(),
                  sourceHash,
                },
              ],
              unallocatedMicros: '0',
            },
          ],
          prepaidFunding: [],
        },
        marks: [
          {
            at: calendar.openAt,
            sourceHash: source(sha256(`${identity}:opening`)),
            cashFlowAdjustedTradingEquityMicros: opening.toString(),
          },
          {
            at: new Date(Date.parse(calendar.openAt) + 60_000).toISOString(),
            sourceHash: source(sha256(`${identity}:minute`)),
            cashFlowAdjustedTradingEquityMicros: (opening + net + cost).toString(),
          },
          {
            at: calendar.closeAt,
            sourceHash: source(sha256(`${identity}:closing`)),
            cashFlowAdjustedTradingEquityMicros: (opening + net + cost).toString(),
          },
        ],
        p95LatencyStress: {
          protocolHash: registration.latencyStressProtocolHash,
          sourceHash: source(sha256(`${identity}:latency`)),
          qualificationPnlMicros: net.toString(),
          executionReceiptHash: source(testHash(`${identity}:execution-receipt`)),
          image: {
            schemaVersion: 'bayn.replay-image-membership.v1',
            repository: 'registry.example.com/bayn',
            imageDigest: `sha256:${definition.imageDigest}`,
            platform: ReplayImagePlatform.Amd64,
            manifestDigest: `sha256:${definition.imageDigest}`,
            configDigest: `sha256:${testHash('config')}`,
            sourceRevision: definition.sourceRevision,
            executableSha256: testHash('executable'),
            dependencyReceiptSha256: testHash('dependencies'),
            policyDefinitionHash: testHash(definition),
            assurance: 'REGISTERED_IMAGE_MEMBERSHIP',
            runnerAuthentication: 'NOT_ESTABLISHED_BY_IMAGE_MEMBERSHIP',
          },
        },
      }
    })
    return { policy: definition.policy, sessions }
  })
  const schedule = [
    ...Result.getOrThrow(registeredSchedule(registration)),
    ...[ObligationClass.Mutation, ObligationClass.Recovery].map((kind) => ({
      obligationId: sha256(kind),
      class: kind,
      dueAt: '2026-11-02T14:30:00.000Z',
      deadlineAt: '2026-11-02T14:30:30.000Z',
      scheduleEvidenceHash: source(sha256(`${kind}:schedule`)),
    })),
  ]
  const input: Omit<typeof SystemAssessmentInputSchema.Type, 'registration'> & { readonly registration: Registration } =
    {
      schemaVersion: 'bayn.system-assessment-input.v1',
      registration,
      asOf,
      registrationReceiptHash: registrationHash,
      sourceCutHash: source(sha256('synthetic captured source cut')),
      calendarEvidence: calendarFixture(registration),
      entryTimingSources: [],
      latencyStressSources: [],
      policies,
      reliability: {
        asOf,
        schedule,
        completions: schedule.map((o) => ({
          obligationId: o.obligationId,
          outcome: ObligationOutcome.Correct,
          completedAt: o.deadlineAt,
          evidenceHash: source(sha256(`${o.class}:completion`)),
        })),
      },
      obligationCoverageHash: source(sha256('complete obligation audit')),
      realism: { expectedDecisionIds: [], expectedFillIds: [], decisions: [], fills: [], unsupportedAssumptions: [] },
      safety: {
        coverage: 'COMPLETE',
        sourceHash: source(sha256('safety audit')),
        registrationHash,
        asOf,
        violations: [],
      },
    }
  return { input, verifiedSources, source }
}

export function assessmentFixture(
  registration?: RetainedRegistration,
): ReturnType<typeof buildAssessmentFixture<RetainedRegistration>>
export function assessmentFixture<Registration extends SystemRegistration>(
  registration: Registration,
): ReturnType<typeof buildAssessmentFixture<Registration>>
export function assessmentFixture(registration: SystemRegistration = registrationFixture()) {
  return buildAssessmentFixture(registration)
}

const buildSupportedAssessmentFixture = <Registration extends SystemRegistration>(registration: Registration) => {
  const fixture = assessmentFixture(registration)
  const decisions: (typeof DecisionRealismSchema.Type)[] = []
  const fills: (typeof FillRealismSchema.Type)[] = []
  for (const policy of fixture.input.policies) {
    const definition = fixture.input.registration.policies.find((p) => p.policy === policy.policy)
    if (definition === undefined) throw new Error('Missing fixture definition')
    for (const session of policy.sessions) {
      const financial = session.financial
      const decisionId = financial?.decisionIds[0]
      const calendar = fixture.input.registration.calendar.sessions.find((s) => s.sessionDate === session.sessionDate)
      if (financial === null || decisionId === undefined || calendar === undefined)
        throw new Error('Missing fixture evidence')
      decisions.push({
        decisionId,
        policyDefinitionHash: session.definitionHash,
        authorityGenerationHash: definition.authorityGenerationHash,
        decisionAt: calendar.openAt,
        persistedAt: calendar.openAt,
        snapshotHash: fixture.source(sha256(`${decisionId}:snapshot`)),
        inputs: [{ contentHash: fixture.source(sha256(`${decisionId}:input`)), availableAt: calendar.openAt }],
      })
      for (const [i, fillId] of financial.fillIds.entries()) {
        const price = 5_000_000_000n + (i % 2 === 0 ? 0n : BigInt(financial.grossRealizedPnlMicros) / 10n)
        const routingStartedAt = new Date(Date.parse(calendar.openAt) + (i + 1) * 1000).toISOString()
        fills.push({
          fillId,
          intentId: sha256(`${fillId}:intent`),
          orderId: sha256(`${fillId}:order`),
          decisionId,
          positionOwnerGenerationHash: definition.authorityGenerationHash,
          kind: ExecutionEvidenceKind.Broker,
          sourceHash: fixture.source(sha256(`${fillId}:receipt`)),
          side: i % 2 === 0 ? OrderSide.Buy : OrderSide.Sell,
          requestedQuantityAtoms: '1000000000',
          cumulativeFilledQuantityAtoms: '1000000000',
          fillQuantityAtoms: '1000000000',
          quantityStepAtoms: '1',
          fillPriceAtoms: (price * 1000n).toString(),
          priceTickAtoms: '10000000',
          limitPriceAtoms: (price * 1000n).toString(),
          pricing: {
            _tag: 'SpotQuote',
            bidPriceAtoms: (price * 1000n).toString(),
            askPriceAtoms: (price * 1000n).toString(),
            sourceHash: fixture.source(sha256(`${fillId}:quote`)),
            availableAt: routingStartedAt,
            freshUntil: calendar.closeAt,
          },
          supportedCapacityAtoms: null,
          capacitySourceHash: null,
          routingStartedAt,
          requestDispatchedAt: routingStartedAt,
          submissionDeadlineAt: calendar.closeAt,
          filledAt: new Date(Date.parse(routingStartedAt) + 10).toISOString(),
          expiresAt: calendar.closeAt,
        })
      }
    }
  }
  return {
    ...fixture,
    input: {
      ...fixture.input,
      realism: {
        expectedDecisionIds: decisions.map((d) => d.decisionId),
        expectedFillIds: fills.map((f) => f.fillId),
        decisions,
        fills,
        unsupportedAssumptions: [],
      },
    },
  }
}
export function supportedAssessmentFixture(
  sessionCount?: number,
  registration?: RetainedRegistration,
): ReturnType<typeof buildSupportedAssessmentFixture<RetainedRegistration>>
export function supportedAssessmentFixture<Registration extends SystemRegistration>(
  sessionCount: number,
  registration: Registration,
): ReturnType<typeof buildSupportedAssessmentFixture<Registration>>
export function supportedAssessmentFixture(
  sessionCount = 20,
  registration: SystemRegistration = registrationFixture(undefined, sessionCount),
) {
  return buildSupportedAssessmentFixture(registration)
}
/** A controlled deterministic process, declared before observations; not a model for market returns. */
export const knownPayoffAssessmentFixture = (
  operatingHours: 'REGULAR_SESSION' | 'NATIVE' = 'REGULAR_SESSION',
  sessionCount = 1,
) => {
  const base = registrationFixture(undefined, sessionCount)
  if (base.schemaVersion !== 'bayn.system-registration.v4') throw new Error('Expected current registration')
  const selected = operatingHours === 'NATIVE' ? nativeRegistrationFixture(base) : base
  const registration = withRegistrationCommitments({
    ...selected,
    statisticalPlan: {
      ...selected.statisticalPlan,
      supports: selected.policies.map((policy) => ({
        policy: policy.policy,
        lowerMicros: policy.policy === JevResearchPolicy.Candidate ? '1000000000' : '100000000',
        upperMicros: policy.policy === JevResearchPolicy.Candidate ? '1000000000' : '100000000',
        sourceHash: testHash('prospectively fixed synthetic deterministic payouts'),
        assumption: 'Synthetic deterministic net payouts known before registration; not a claim about market returns.',
      })),
    },
  })
  return supportedAssessmentFixture(sessionCount, registration)
}

import { ReplayImagePlatform } from './replay-image-platform'

import { expect, test } from 'bun:test'
import { Result } from 'effect'

import { registrationFixture, testHash } from './fixtures.test-support'
import { validateSystemRegistration } from './policy'
import {
  makeExecutionRiskPolicy,
  makeV7PaperExecutionRiskPolicy,
  makeV8PaperExecutionRiskPolicy,
} from '../execution/risk-policy'
import { BrokerEnvironment } from '../broker/identity'
import { JevAcceptanceVersion, JevResearchPolicy } from '../jev/acceptance'
import { candidateJevProtocolV59Document, candidateJevProtocolV60Document } from '../jev/protocol'

test('an arbitrary risk-policy hash cannot authorize prospective qualification', () => {
  const registration = registrationFixture()
  for (const definition of registration.policies) {
    const changed = {
      ...registration,
      policies: registration.policies.map((policy) =>
        policy.policy === definition.policy ? { ...policy, riskPolicyHash: testHash('expanded limits') } : policy,
      ),
    }
    expect(Result.isFailure(validateSystemRegistration(changed))).toBe(true)
  }
})

test('qualification derives its limits from the existing approved execution policy', () => {
  const registration = registrationFixture()
  for (const environment of [BrokerEnvironment.Live, BrokerEnvironment.Sandbox]) {
    const policies = registration.policies.map((definition) => {
      const riskPolicy = Result.getOrThrow(
        makeExecutionRiskPolicy(definition.riskPolicy.accountId, definition.riskPolicy.allowedSymbols, environment),
      )
      return { ...definition, riskPolicy, riskPolicyHash: testHash(riskPolicy) }
    })
    expect(Result.isSuccess(validateSystemRegistration({ ...registration, policies }))).toBe(true)
  }
})

test('qualification admits exact V8 paper policy only on v60 Candidate and rejects V8 on v50/v59 or non-Jev roles', () => {
  const v60Registration = registrationFixture(
    undefined,
    20,
    JevAcceptanceVersion.Current,
    candidateJevProtocolV60Document,
  )
  const v60Candidate = v60Registration.policies.find((policy) => policy.policy === JevResearchPolicy.Candidate)
  if (v60Candidate === undefined) throw new Error('Missing v60 Candidate policy')
  const v8CandidateRisk = Result.getOrThrow(
    makeV8PaperExecutionRiskPolicy(v60Candidate.riskPolicy.accountId, v60Candidate.riskPolicy.allowedSymbols),
  )
  const v7CandidateRisk = Result.getOrThrow(
    makeV7PaperExecutionRiskPolicy(v60Candidate.riskPolicy.accountId, v60Candidate.riskPolicy.allowedSymbols),
  )
  const v6CandidateRisk = Result.getOrThrow(
    makeExecutionRiskPolicy(
      v60Candidate.riskPolicy.accountId,
      v60Candidate.riskPolicy.allowedSymbols,
      BrokerEnvironment.Sandbox,
    ),
  )
  const v4LiveCandidateRisk = Result.getOrThrow(
    makeExecutionRiskPolicy(
      v60Candidate.riskPolicy.accountId,
      v60Candidate.riskPolicy.allowedSymbols,
      BrokerEnvironment.Live,
    ),
  )

  const v60WithCandidateRisk = (
    riskPolicy: typeof v8CandidateRisk | typeof v7CandidateRisk | typeof v6CandidateRisk | typeof v4LiveCandidateRisk,
  ) => ({
    ...v60Registration,
    policies: v60Registration.policies.map((policy) =>
      policy.policy === JevResearchPolicy.Candidate
        ? { ...policy, riskPolicy, riskPolicyHash: testHash(riskPolicy) }
        : policy,
    ),
  })

  // Positive: v60 Candidate admits exact V8 while non-Jev controls retain standard policies.
  expect(Result.isSuccess(validateSystemRegistration(v60WithCandidateRisk(v8CandidateRisk)))).toBe(true)

  // Negative: v60 Candidate rejects V7, Sandbox v6, and Live v4.
  for (const riskPolicy of [v7CandidateRisk, v6CandidateRisk, v4LiveCandidateRisk]) {
    expect(Result.isFailure(validateSystemRegistration(v60WithCandidateRisk(riskPolicy)))).toBe(true)
  }

  // Negative: non-Jev roles on v60 reject V8.
  for (const definition of v60Registration.policies.filter((policy) => policy.policy !== JevResearchPolicy.Candidate)) {
    const riskPolicy = Result.getOrThrow(
      makeV8PaperExecutionRiskPolicy(definition.riskPolicy.accountId, definition.riskPolicy.allowedSymbols),
    )
    const policies = v60Registration.policies.map((policy) =>
      policy.policy === definition.policy ? { ...policy, riskPolicy, riskPolicyHash: testHash(riskPolicy) } : policy,
    )
    expect(Result.isFailure(validateSystemRegistration({ ...v60Registration, policies }))).toBe(true)
  }

  // Negative: V8 mutations, non-null turnover, slippage expansion, and foreign account fail on v60 Candidate.
  for (const riskPolicy of [
    ...[
      'maxOrderNotionalMicros',
      'maxSymbolExposureMicros',
      'maxGrossExposureMicros',
      'maxNetExposureMicros',
      'maxDailyLossMicros',
      'maxDrawdownMicros',
    ].map((key) => ({
      ...v8CandidateRisk,
      [key]: (BigInt(v8CandidateRisk[key as keyof typeof v8CandidateRisk] as string) + 1n).toString(),
    })),
    { ...v8CandidateRisk, maxDailyTradedNotionalMicros: '200000000000' },
    { ...v8CandidateRisk, maxAdverseSlippageBps: v8CandidateRisk.maxAdverseSlippageBps + 1 },
    { ...v8CandidateRisk, accountId: 'foreign-account' },
  ]) {
    expect(
      Result.isFailure(
        validateSystemRegistration({
          ...v60Registration,
          policies: v60Registration.policies.map((policy) =>
            policy.policy === JevResearchPolicy.Candidate
              ? { ...policy, riskPolicy, riskPolicyHash: testHash(riskPolicy) }
              : policy,
          ),
        }),
      ),
    ).toBe(true)
  }

  // Default v50 registration rejects V8 on Candidate and across all policies.
  const v50Registration = registrationFixture()
  const v50V8Policies = v50Registration.policies.map((definition) => {
    const riskPolicy = Result.getOrThrow(
      makeV8PaperExecutionRiskPolicy(definition.riskPolicy.accountId, definition.riskPolicy.allowedSymbols),
    )
    return { ...definition, riskPolicy, riskPolicyHash: testHash(riskPolicy) }
  })
  expect(Result.isFailure(validateSystemRegistration({ ...v50Registration, policies: v50V8Policies }))).toBe(true)
  expect(
    Result.isFailure(
      validateSystemRegistration({
        ...v50Registration,
        policies: v50Registration.policies.map((definition) =>
          definition.policy === JevResearchPolicy.Candidate
            ? {
                ...definition,
                riskPolicy: Result.getOrThrow(
                  makeV8PaperExecutionRiskPolicy(definition.riskPolicy.accountId, definition.riskPolicy.allowedSymbols),
                ),
                riskPolicyHash: testHash(
                  Result.getOrThrow(
                    makeV8PaperExecutionRiskPolicy(
                      definition.riskPolicy.accountId,
                      definition.riskPolicy.allowedSymbols,
                    ),
                  ),
                ),
              }
            : definition,
        ),
      }),
    ),
  ).toBe(true)

  // v59 registration admits V7 on Candidate and rejects V8 and Live v4.
  const v59Registration = registrationFixture(
    undefined,
    20,
    JevAcceptanceVersion.Current,
    candidateJevProtocolV59Document,
  )
  const v59Candidate = v59Registration.policies.find((policy) => policy.policy === JevResearchPolicy.Candidate)
  if (v59Candidate === undefined) throw new Error('Missing v59 Candidate policy')
  const v59WithCandidate = (
    riskPolicy: typeof v8CandidateRisk | typeof v7CandidateRisk | typeof v4LiveCandidateRisk,
  ) => ({
    ...v59Registration,
    policies: v59Registration.policies.map((policy) =>
      policy.policy === JevResearchPolicy.Candidate
        ? { ...policy, riskPolicy, riskPolicyHash: testHash(riskPolicy) }
        : policy,
    ),
  })
  const v59V7 = Result.getOrThrow(
    makeV7PaperExecutionRiskPolicy(v59Candidate.riskPolicy.accountId, v59Candidate.riskPolicy.allowedSymbols),
  )
  const v59V8 = Result.getOrThrow(
    makeV8PaperExecutionRiskPolicy(v59Candidate.riskPolicy.accountId, v59Candidate.riskPolicy.allowedSymbols),
  )
  const v59Live = Result.getOrThrow(
    makeExecutionRiskPolicy(
      v59Candidate.riskPolicy.accountId,
      v59Candidate.riskPolicy.allowedSymbols,
      BrokerEnvironment.Live,
    ),
  )
  expect(Result.isSuccess(validateSystemRegistration(v59WithCandidate(v59V7)))).toBe(true)
  expect(Result.isFailure(validateSystemRegistration(v59WithCandidate(v59V8)))).toBe(true)
  expect(Result.isFailure(validateSystemRegistration(v59WithCandidate(v59Live)))).toBe(true)
})

test('rehashed expanded limits and a foreign account cannot become an approved risk policy', () => {
  const registration = registrationFixture()
  for (const definition of registration.policies) {
    const original = definition.riskPolicy
    for (const riskPolicy of [
      ...[
        'maxOrderNotionalMicros',
        'maxSymbolExposureMicros',
        'maxGrossExposureMicros',
        'maxNetExposureMicros',
        'maxDailyTradedNotionalMicros',
        'maxDailyLossMicros',
        'maxDrawdownMicros',
      ].map((key) => ({ ...original, [key]: '9999999999999' })),
      { ...original, maxIntentAgeMs: original.maxIntentAgeMs + 1 },
      { ...original, maxBrokerStateAgeMs: original.maxBrokerStateAgeMs + 1 },
      { ...original, maxMarketDataAgeMs: original.maxMarketDataAgeMs + 1 },
      { ...original, maxAdverseSlippageBps: original.maxAdverseSlippageBps + 1 },
      { ...original, maxOpenOrders: original.maxOpenOrders + 1 },
      { ...original, decisionTtlMs: original.decisionTtlMs + 1 },
      { ...original, accountId: 'foreign-account' },
    ]) {
      const policies = registration.policies.map((policy) =>
        policy.policy === definition.policy ? { ...policy, riskPolicy, riskPolicyHash: testHash(riskPolicy) } : policy,
      )
      expect(Result.isFailure(validateSystemRegistration({ ...registration, policies }))).toBe(true)
    }
  }
})

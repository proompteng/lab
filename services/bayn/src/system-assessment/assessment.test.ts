import { describe, expect, test } from 'bun:test'
import { Result } from 'effect'

import { evaluateSystemAssessment, EdgeStatus, ProfitabilityStatus, QualificationVerdict } from './assessment'
import { JevNumericalVerdict, JevAcceptanceVersion, JevResearchPolicy } from '../jev/acceptance'
import {
  assessmentFixture,
  knownPayoffAssessmentFixture,
  nativeRegistrationFixture,
  supportedAssessmentFixture,
  registrationFixture,
  withRegistrationCommitments,
  testHash,
} from './fixtures.test-support'
import { assessSession, exactUsd } from './session'
import { validateSystemRegistration, verifyStoredSystemRegistration } from './policy'
import { CashAdjustmentKind } from './cash-flows'
import { OperatingCostCoverage } from '../operating-costs'
import { ObligationClass, ReliabilityStatus } from './reliability'
import { evaluateEconomicQualification } from './economic-qualification'
import { preparedAlphaRegistrationFixture } from './prepared-alpha-registration.test-support'
import { ResearchStrategyEngine } from './strategy-binding'

describe('complete system qualification', () => {
  test.each([JevResearchPolicy.Candidate, JevResearchPolicy.Incumbent])(
    'native paired risk limits apply to the %s account',
    (breachedPolicy) => {
      const registration = preparedAlphaRegistrationFixture(
        nativeRegistrationFixture(registrationFixture(undefined, 1)),
        {
          candidate: ResearchStrategyEngine.Jev,
          incumbent: ResearchStrategyEngine.Jev,
        },
      )
      const { input, verifiedSources } = supportedAssessmentFixture(1, registration)
      const measure = (breach: boolean, incumbentExecutionBound = true) =>
        Result.getOrThrow(
          evaluateEconomicQualification(
            registration,
            input.policies.map((policy) => {
              const definition = registration.policies.find((entry) => entry.policy === policy.policy)
              if (definition === undefined) throw new Error('Missing registered policy')
              const sessions = policy.sessions.map((session) => {
                if (!breach || policy.policy !== breachedPolicy)
                  return Result.getOrThrow(
                    assessSession(session, registration, definition, input.asOf, verifiedSources),
                  )
                const opening = session.marks[0]
                if (opening === undefined) throw new Error('Missing opening mark')
                const sourceHash = testHash(['matched risk breach', policy.policy])
                verifiedSources.add(sourceHash)
                const trough = {
                  at: new Date(Date.parse(opening.at) + 30_000).toISOString(),
                  sourceHash,
                  cashFlowAdjustedTradingEquityMicros: (
                    BigInt(opening.cashFlowAdjustedTradingEquityMicros) -
                    BigInt(definition.riskPolicy.maxDailyLossMicros) -
                    BigInt(definition.riskPolicy.maxDrawdownMicros)
                  ).toString(),
                }
                const marks = [...session.marks, trough].sort((a, b) => a.at.localeCompare(b.at))
                return Result.getOrThrow(
                  assessSession({ ...session, marks }, registration, definition, input.asOf, verifiedSources),
                )
              })
              return { policy: policy.policy, definitionHash: testHash(definition), sessions }
            }),
            incumbentExecutionBound,
          ),
        )
      expect(measure(false)).toMatchObject({ checks: { drawdown: true, sessionLoss: true } })
      expect(measure(true)).toMatchObject({ checks: { drawdown: false, sessionLoss: false } })
      if (breachedPolicy === JevResearchPolicy.Incumbent)
        expect(measure(true, false)).toMatchObject({ checks: { drawdown: true, sessionLoss: true } })
    },
  )

  test.each([JevResearchPolicy.Candidate, JevResearchPolicy.Incumbent])(
    'native qualification rejects a rebased %s with different physical opening equity',
    (policy) => {
      const { input, verifiedSources } = knownPayoffAssessmentFixture('NATIVE')
      expect(Result.getOrThrow(evaluateSystemAssessment(input, verifiedSources)).verdict).toBe(
        QualificationVerdict.Qualified,
      )
      const sourceHash = testHash([policy, 'independently captured smaller opening book'])
      const changed = {
        ...input,
        policies: input.policies.map((book) =>
          book.policy !== policy
            ? book
            : {
                ...book,
                sessions: book.sessions.map((session) => {
                  if (session.financial === null || session.operatingCosts.trading === null)
                    throw new Error('Missing complete opening book')
                  const bridge = session.financial.cashInventory
                  const offset = 50_000_000_000n
                  return {
                    ...session,
                    financial: {
                      ...session.financial,
                      sourceHash,
                      cashInventory: {
                        ...bridge,
                        openingEquityMicros: (BigInt(bridge.openingEquityMicros) - offset).toString(),
                        closingEquityMicros: (BigInt(bridge.closingEquityMicros) - offset).toString(),
                      },
                    },
                    operatingCosts: {
                      ...session.operatingCosts,
                      trading: { ...session.operatingCosts.trading, sourceHash },
                    },
                  }
                }),
              },
        ),
      }
      const result = Result.getOrThrow(evaluateSystemAssessment(changed, new Set([...verifiedSources, sourceHash])))
      expect(result.verdict).toBe(QualificationVerdict.Rejected)
      expect(result.violations).toContain(
        `${policy}:${input.registration.calendar.sessions[0]?.sessionDate}:OPENING_ALLOCATION_MISMATCH`,
      )
      expect(result.edge.status).toBe(EdgeStatus.Undetermined)
    },
  )

  test.each(['4900', '-4900'])(
    'posted settlement rounding %s contributes once to economic profit and the cash bridge',
    (rounding) => {
      const { input, verifiedSources } = supportedAssessmentFixture()
      const definition = input.registration.policies.find((p) => p.policy === 'JEV')
      const original = input.policies.find((p) => p.policy === 'JEV')?.sessions[0]
      if (definition === undefined || original?.financial == null || original.operatingCosts.trading === null)
        throw new Error('Missing economic fixture')
      const sourceHash = testHash({ original: original.financial.sourceHash, rounding })
      verifiedSources.add(sourceHash)
      const adjustment = BigInt(rounding)
      const session = {
        ...original,
        financial: {
          ...original.financial,
          sourceHash,
          cashSettlementRoundingMicros: rounding,
          cashInventory: {
            ...original.financial.cashInventory,
            closingEquityMicros: (BigInt(original.financial.cashInventory.closingEquityMicros) + adjustment).toString(),
          },
        },
        operatingCosts: {
          ...original.operatingCosts,
          trading: {
            ...original.operatingCosts.trading,
            sourceHash,
            netPnlAfterExecutionFeesMicros: (
              BigInt(original.operatingCosts.trading.netPnlAfterExecutionFeesMicros) + adjustment
            ).toString(),
          },
        },
        marks: original.marks.map((mark, index) =>
          index === 0
            ? mark
            : {
                ...mark,
                cashFlowAdjustedTradingEquityMicros: (
                  BigInt(mark.cashFlowAdjustedTradingEquityMicros) + adjustment
                ).toString(),
              },
        ),
      }
      const result = Result.getOrThrow(
        assessSession(session, input.registration, definition, input.asOf, verifiedSources),
      )
      expect(result.netEconomicPnlMicros).toBe((1_000_000_000n + adjustment).toString())
      expect(result.economicEvidenceComplete).toBe(true)
      expect(result.violations).not.toContain('CASH_INVENTORY_MISMATCH')
    },
  )

  test('fully evidenced open inventory does not erase measured profit but still prevents flat-close qualification', () => {
    const { input, verifiedSources } = supportedAssessmentFixture()
    const definition = input.registration.policies.find((p) => p.policy === 'JEV')
    const original = input.policies.find((p) => p.policy === 'JEV')?.sessions[0]
    if (definition === undefined || original?.financial == null) throw new Error('Missing economic fixture')
    const session = {
      ...original,
      financial: { ...original.financial, openingPositionCount: 1, closingPositionCount: 1 },
    }
    const result = Result.getOrThrow(
      assessSession(session, input.registration, definition, input.asOf, verifiedSources),
    )
    expect(result.netEconomicPnlMicros).toBe('1000000000')
    expect(result.economicEvidenceComplete).toBe(true)
    expect(result.missing).toContain('NONFLAT_SESSION')
    expect(result.numerical.status).toBe('UNRESOLVED')
  })

  test('missing inference capture for any policy remains an unknown total and prevents qualification', () => {
    const { input, verifiedSources } = supportedAssessmentFixture()
    for (const missingPolicy of input.policies) {
      const changed = {
        ...input,
        policies: input.policies.map((policy) =>
          policy.policy !== missingPolicy.policy
            ? policy
            : {
                ...policy,
                sessions: policy.sessions.map((session) => ({ ...session, inferenceEvidence: null })),
              },
        ),
      }
      const result = Result.getOrThrow(evaluateSystemAssessment(changed, verifiedSources))
      expect(result.verdict).toBe(QualificationVerdict.Inconclusive)
      expect(result.edge.status).toBe(EdgeStatus.Undetermined)
      expect(result.evidenceComplete).toBe(false)
      expect(
        result.missing.some(
          (reason) => reason.startsWith(`${missingPolicy.policy}:`) && reason.endsWith('MISSING_INFERENCE_EVIDENCE'),
        ),
      ).toBe(true)
      if (missingPolicy.policy === 'JEV') {
        expect(result.profitability.status).toBe(ProfitabilityStatus.Undetermined)
        expect(result.profitability.netEconomicPnlMicros).toBeNull()
      } else expect(result.profitability.status).toBe(ProfitabilityStatus.Profitable)
    }
  })

  test('verified replacement tariff bytes cannot change the prospectively registered costs', () => {
    const { input, verifiedSources } = supportedAssessmentFixture()
    const changed = {
      schemaVersion: 'bayn.inference-rate-card.v1',
      rates: [
        {
          provider: 'typesafe',
          model: 'jev-1.13.0',
          currency: 'USD',
          source: 'synthetic changed tariff',
          effectiveFrom: '2026-01-01T00:00:00.000Z',
          effectiveUntil: '2027-01-01T00:00:00.000Z',
          inputMicrosPerMillionTokens: '1',
          outputMicrosPerMillionTokens: '0',
        },
      ],
    }
    verifiedSources.add(testHash(changed))
    const result = Result.getOrThrow(
      evaluateSystemAssessment(
        {
          ...input,
          policies: input.policies.map((p) => ({
            ...p,
            sessions: p.sessions.map((s) => ({ ...s, inferenceRateCard: changed })),
          })),
        },
        verifiedSources,
      ),
    )
    expect(result.verdict).not.toBe(QualificationVerdict.Qualified)
    expect(result.violations.some((reason) => reason.endsWith('INFERENCE_TARIFF_REGISTRATION_MISMATCH'))).toBe(true)
  })
  test('complete synthetic observations retain profit and diagnostics without establishing edge', () => {
    const { input, verifiedSources } = supportedAssessmentFixture()
    const result = Result.getOrThrow(evaluateSystemAssessment(input, verifiedSources))
    expect(result.verdict).toBe(QualificationVerdict.Rejected)
    expect(result.edge.status).toBe(EdgeStatus.NotEstablished)
    expect(
      result.numerical !== null && 'checks' in result.numerical && result.numerical.checks?.positiveProfitLowerBound,
    ).toBe(false)
    const incomplete = new Set(verifiedSources)
    incomplete.delete(input.obligationCoverageHash)
    const missing = Result.getOrThrow(evaluateSystemAssessment(input, incomplete))
    expect(missing.verdict).not.toBe(QualificationVerdict.Qualified)
  })
  test('complete base evidence retains reliability without stress replay or invented recovery work', () => {
    const { input, verifiedSources } = supportedAssessmentFixture(4)
    const recoveryIds = new Set(
      input.reliability.schedule
        .filter((item) => item.class === ObligationClass.Recovery)
        .map((item) => item.obligationId),
    )
    const changed = {
      ...input,
      policies: input.policies.map((policy) => ({
        ...policy,
        sessions: policy.sessions.map((session) => ({ ...session, p95LatencyStress: null })),
      })),
      reliability: {
        ...input.reliability,
        schedule: input.reliability.schedule.filter((item) => !recoveryIds.has(item.obligationId)),
        completions: input.reliability.completions.filter((item) => !recoveryIds.has(item.obligationId)),
      },
    }
    const result = Result.getOrThrow(evaluateSystemAssessment(changed, verifiedSources))
    expect(result.verdict).toBe(QualificationVerdict.Rejected)
    expect(result.reliability.status).toBe(ReliabilityStatus.MeetsTarget)
    expect(result.reliability.classes.find((item) => item.class === ObligationClass.Recovery)?.status).toBe(
      ReliabilityStatus.NotApplicable,
    )
    expect(
      result.numerical && 'metrics' in result.numerical && result.numerical.metrics.p95LatencyStressNetPnlUsd,
    ).toBeNull()
    const unaudited = new Set(verifiedSources)
    unaudited.delete(input.obligationCoverageHash)
    expect(Result.getOrThrow(evaluateSystemAssessment(changed, unaudited)).verdict).not.toBe(
      QualificationVerdict.Qualified,
    )
  })

  test('fully attributed sample profit does not establish qualification when execution evidence is absent', () => {
    const { input, verifiedSources } = assessmentFixture()
    const result = Result.getOrThrow(evaluateSystemAssessment(input, verifiedSources))
    expect(result.profitability.status).toBe(ProfitabilityStatus.Profitable)
    expect(result.profitability.netEconomicPnlMicros).toBe('20000000000')
    expect(result.verdict).toBe(QualificationVerdict.Rejected)
    expect(result.violations).toContain('FILL_REALISM_COVERAGE_MISMATCH')
    expect(result.edge.status).toBe(EdgeStatus.Undetermined)
    expect(result.numerical?.verdict).toBe(JevNumericalVerdict.Missed)
  })

  test('unknown expenses remain unknown, while imported complete invoices determine actual economics', () => {
    const { input, verifiedSources } = assessmentFixture()
    const candidate = input.policies[0]
    const definition = input.registration.policies[0]
    const session = candidate?.sessions[0]
    expect(session).toBeDefined()
    expect(definition).toBeDefined()
    if (session === undefined || definition === undefined) throw new Error('Missing test fixture')
    const result = Result.getOrThrow(
      assessSession(session, input.registration, definition, input.asOf, verifiedSources),
    )
    expect(result.netEconomicPnlMicros).toBe('1000000000')
    expect(result.qualificationPnlMicros).toBe('1000000000')
    const missing = Result.getOrThrow(
      assessSession(
        {
          ...session,
          operatingCosts: {
            ...session.operatingCosts,
            coverage: session.operatingCosts.coverage.map((row) => ({
              ...row,
              status: OperatingCostCoverage.Unknown,
              sourceHash: null,
            })),
          },
        },
        input.registration,
        definition,
        input.asOf,
        verifiedSources,
      ),
    )
    expect(missing.netEconomicPnlMicros).toBeNull()
    expect(missing.numerical.status).toBe('UNRESOLVED')
  })

  test('removing a losing or blocked session and resetting an attempt cannot create a valid evaluation', () => {
    const { input, verifiedSources } = assessmentFixture()
    expect(
      Result.isFailure(
        evaluateSystemAssessment(
          { ...input, policies: input.policies.map((p) => ({ ...p, sessions: p.sessions.slice(1) })) },
          verifiedSources,
        ),
      ),
    ).toBe(true)
    expect(Result.isFailure(validateSystemRegistration({ ...input.registration, attemptIndex: 0 }))).toBe(true)
    expect(
      Result.isFailure(
        validateSystemRegistration({
          ...input.registration,
          calendar: { ...input.registration.calendar, operatingHours: '24_7' },
        }),
      ),
    ).toBe(true)
  })

  test('registration is prospective and binds all four definitions and the frozen protocol', () => {
    const { input } = assessmentFixture()
    expect(Result.isSuccess(validateSystemRegistration(input.registration))).toBe(true)
    expect(
      Result.isFailure(validateSystemRegistration({ ...input.registration, registeredAt: '2026-11-02T14:30:00.000Z' })),
    ).toBe(true)
    expect(
      Result.isFailure(validateSystemRegistration({ ...input.registration, acceptanceProtocolHash: 'f'.repeat(64) })),
    ).toBe(true)
    expect(
      Result.isFailure(
        validateSystemRegistration({
          ...input.registration,
          policies: input.registration.policies.map((p) => ({ ...p, policy: 'JEV' })),
        }),
      ),
    ).toBe(true)
  })

  test('native controls cannot register substituted source, protocol, prompt or execution identities', () => {
    const { input } = assessmentFixture()
    for (const control of ['REPEATED_MOMENTUM', 'JEV_ABLATION'] as const)
      for (const field of [
        'strategyHash',
        'parametersHash',
        'protocolHash',
        'promptsHash',
        'executionModelHash',
      ] as const) {
        const registration = {
          ...input.registration,
          policies: input.registration.policies.map((p) =>
            p.policy === control ? { ...p, [field]: 'f'.repeat(64) } : p,
          ),
        }
        expect(Result.isFailure(validateSystemRegistration(registration))).toBe(true)
      }
  })

  test('current attempts have no bootstrap quota while retained research keeps its original resolution rule', () => {
    const { input } = assessmentFixture()
    expect(Result.isSuccess(validateSystemRegistration({ ...input.registration, attemptIndex: 13 }))).toBe(true)
    const retained = registrationFixture(undefined, 4, JevAcceptanceVersion.RetainedV5)
    expect(
      Result.isFailure(validateSystemRegistration({ ...retained, attemptIndex: 13 }, JevAcceptanceVersion.RetainedV5)),
    ).toBe(true)
  })

  test('mark and cash reconciliation disagreement cannot produce a passing result', () => {
    const { input, verifiedSources } = assessmentFixture()
    const result = Result.getOrThrow(
      evaluateSystemAssessment(
        {
          ...input,
          policies: input.policies.map((p) => ({
            ...p,
            sessions: p.sessions.map((s) => ({
              ...s,
              financial:
                s.financial === null
                  ? null
                  : { ...s.financial, cashInventory: { ...s.financial.cashInventory, netExternalFlowsMicros: '1' } },
            })),
          })),
        },
        verifiedSources,
      ),
    )
    expect(result.profitability.status).toBe(ProfitabilityStatus.Undetermined)
    expect(result.verdict).toBe(QualificationVerdict.Rejected)
  })

  test('microdollar conversions preserve exact inputs and reject loss of precision', () => {
    for (const amount of [0n, 1n, -1n, 1234567n, 100000000000n]) expect(Result.isSuccess(exactUsd(amount))).toBe(true)
    expect(Result.isFailure(exactUsd(999999999999999999n))).toBe(true)
  })
})

test.each([1, 3, 7, 21])(
  'assesses a complete %i-session window and rejects missing trailing evidence',
  (sessionCount) => {
    const { input, verifiedSources } = supportedAssessmentFixture(sessionCount)
    const report = Result.getOrThrow(evaluateSystemAssessment(input, verifiedSources))
    expect(report.policies.every((policy) => policy.sessions.length === sessionCount)).toBe(true)
    expect(report.profitability.status).toBe(ProfitabilityStatus.Profitable)
    expect(
      Result.isFailure(
        evaluateSystemAssessment(
          {
            ...input,
            policies: input.policies.map((policy, index) =>
              index === 0 ? { ...policy, sessions: policy.sessions.slice(0, -1) } : policy,
            ),
          },
          verifiedSources,
        ),
      ),
    ).toBe(true)
  },
)

test('retained policy verification reproduces the original evaluator receipt and never admits it as a new policy', () => {
  const registration = withRegistrationCommitments({
    ...registrationFixture(undefined, 20, JevAcceptanceVersion.RetainedV2),
    policyHash: '7e465b71f52ae99a7f5a5254f04fde8b6432091f63ff51ef42bd1de02f92f90b',
    acceptanceProtocolHash: '33be41cdb552c926fdf003dd9320d570db4cd0012ae15227bc8338fd5f571375',
  })
  expect(Result.isFailure(validateSystemRegistration(registration))).toBe(true)
  const retained = Result.getOrThrow(verifyStoredSystemRegistration(registration))
  expect(retained.version).toBe(JevAcceptanceVersion.RetainedV2)
  const { input, verifiedSources } = assessmentFixture(registration)
  const result = Result.getOrThrow(evaluateSystemAssessment(input, verifiedSources, retained.version))
  // Golden receipt generated from the evaluator at 04bfb608d348b86f5a72f2e246ab238bf8dd2312.
  expect(result.assessmentHash).toBe('fb1a3e418a32986bc16b60fb56a81da05765a69c389420c348b1a90a14e467d2')
  expect(result.inputHash).toBe('cefaa1156583835084239478969ccdd7c872b7a91c1c540566021eecd68357a6')
  expect(Result.isFailure(verifyStoredSystemRegistration({ ...registration, policyHash: '0'.repeat(64) }))).toBe(true)
  expect(
    Result.isFailure(
      verifyStoredSystemRegistration({
        ...registration,
        calendar: { ...registration.calendar, sessions: registration.calendar.sessions.slice(0, 3) },
      }),
    ),
  ).toBe(true)
})

test('registered-window v3 history keeps its original receipt identity', () => {
  const { input, verifiedSources } = assessmentFixture(
    registrationFixture(undefined, 20, JevAcceptanceVersion.RetainedV3),
  )
  const result = Result.getOrThrow(evaluateSystemAssessment(input, verifiedSources, JevAcceptanceVersion.RetainedV3))
  expect(result.assessmentHash).toBe('45791184ec318686a8e9293ebcd9a676a5155816e442acadd3242c1752d8e007')
  expect(result.inputHash).toBe('e0f0280bc287fb1ac58b0e3066abe6d823b72194a15a74bbd02eaa7ee06ca80a')
  expect(Result.isFailure(validateSystemRegistration(input.registration))).toBe(true)
})

describe('native capital continuity, post-close cost cuts, and fill scope', () => {
  test.each([
    [JevResearchPolicy.Candidate, 398_985_000_000n],
    [JevResearchPolicy.Incumbent, -50_000_000_000n],
  ] as const)(
    'multi-session native qualification passes with continuous equity and rejects overnight jump on %s',
    (policy, delta) => {
      const { input, verifiedSources } = knownPayoffAssessmentFixture('NATIVE', 2)
      const baseline = Result.getOrThrow(evaluateSystemAssessment(input, verifiedSources))
      expect(baseline.verdict).toBe(QualificationVerdict.Qualified)
      expect(baseline.edge.status).toBe(EdgeStatus.Established)

      const secondSessionDate = input.registration.calendar.sessions[1]?.sessionDate
      if (secondSessionDate === undefined) throw new Error('Missing second session')
      const sourceHash = testHash([policy, 'overnight equity jump', delta.toString()])
      verifiedSources.add(sourceHash)
      const changed = {
        ...input,
        policies: input.policies.map((book) =>
          book.policy !== policy
            ? book
            : {
                ...book,
                sessions: book.sessions.map((session, index) => {
                  if (index !== 1 || session.financial === null || session.operatingCosts.trading === null)
                    return session
                  const bridge = session.financial.cashInventory
                  return {
                    ...session,
                    financial: {
                      ...session.financial,
                      sourceHash,
                      cashInventory: {
                        ...bridge,
                        openingEquityMicros: (BigInt(bridge.openingEquityMicros) + delta).toString(),
                        closingEquityMicros: (BigInt(bridge.closingEquityMicros) + delta).toString(),
                      },
                    },
                    operatingCosts: {
                      ...session.operatingCosts,
                      trading: { ...session.operatingCosts.trading, sourceHash },
                    },
                  }
                }),
              },
        ),
      }
      const result = Result.getOrThrow(evaluateSystemAssessment(changed, verifiedSources))
      expect(result.verdict).toBe(QualificationVerdict.Rejected)
      expect(result.violations).toContain(`${policy}:${secondSessionDate}:INTERSESSION_EQUITY_MISMATCH`)
      expect(result.edge.status).toBe(EdgeStatus.Undetermined)
    },
  )

  test('native qualification rejects intraday external cash-flow round-trips even with zero net flow', () => {
    const { input, verifiedSources } = knownPayoffAssessmentFixture('NATIVE')
    const calendar = input.registration.calendar.sessions[0]
    if (calendar === undefined) throw new Error('Missing session calendar')
    const deposit = {
      movementId: testHash('native deposit'),
      sourceHash: testHash('native deposit source'),
      kind: CashAdjustmentKind.External,
      at: new Date(Date.parse(calendar.openAt) + 1000).toISOString(),
      amountMicros: '400000000000',
    }
    const withdraw = {
      movementId: testHash('native withdraw'),
      sourceHash: testHash('native withdraw source'),
      kind: CashAdjustmentKind.External,
      at: new Date(Date.parse(calendar.closeAt) - 1000).toISOString(),
      amountMicros: '-400000000000',
    }
    verifiedSources.add(deposit.sourceHash)
    verifiedSources.add(withdraw.sourceHash)
    const changed = {
      ...input,
      policies: input.policies.map((book) =>
        book.policy !== JevResearchPolicy.Candidate
          ? book
          : {
              ...book,
              sessions: book.sessions.map((session, index) => {
                if (index !== 0 || session.cashFlows === null) return session
                const cashFlows = { ...session.cashFlows, movements: [deposit, withdraw] }
                verifiedSources.add(testHash(cashFlows))
                return { ...session, cashFlows }
              }),
            },
      ),
    }
    const result = Result.getOrThrow(evaluateSystemAssessment(changed, verifiedSources))
    expect(result.verdict).toBe(QualificationVerdict.Rejected)
    expect(result.violations).toContain(
      `${JevResearchPolicy.Candidate}:${calendar.sessionDate}:UNSUPPORTED_NATIVE_CASH_FLOW`,
    )
  })

  test('pre-close and future inference or operating cost cuts are rejected', () => {
    const { input, verifiedSources } = knownPayoffAssessmentFixture('NATIVE')
    const calendar = input.registration.calendar.sessions[0]
    if (calendar === undefined) throw new Error('Missing session calendar')
    const preClose = new Date(Date.parse(calendar.openAt) + 1000).toISOString()
    const afterAsOf = new Date(Date.parse(input.asOf) + 1000).toISOString()
    const withCostAsOfResult = (inferenceAsOf: string, operatingAsOf: string) =>
      evaluateSystemAssessment(
        {
          ...input,
          policies: input.policies.map((book) =>
            book.policy !== JevResearchPolicy.Candidate
              ? book
              : {
                  ...book,
                  sessions: book.sessions.map((session, index) => {
                    if (index !== 0) return session
                    const inferenceEvidence = {
                      ...(session.inferenceEvidence as Record<string, unknown>),
                      asOf: inferenceAsOf,
                    }
                    verifiedSources.add(testHash(inferenceEvidence))
                    return {
                      ...session,
                      inferenceEvidence,
                      operatingCosts: { ...session.operatingCosts, asOf: operatingAsOf },
                    }
                  }),
                },
          ),
        },
        verifiedSources,
      )

    const preCloseResult = Result.getOrThrow(withCostAsOfResult(preClose, preClose))
    expect(preCloseResult.verdict).toBe(QualificationVerdict.Rejected)
    expect(preCloseResult.violations).toContain(
      `${JevResearchPolicy.Candidate}:${calendar.sessionDate}:INFERENCE_SCOPE_MISMATCH`,
    )
    expect(preCloseResult.violations).toContain(
      `${JevResearchPolicy.Candidate}:${calendar.sessionDate}:PREMATURE_COST_EVIDENCE`,
    )

    expect(Result.isFailure(withCostAsOfResult(afterAsOf, input.asOf))).toBe(true)

    const futureInferenceResult = Result.getOrThrow(withCostAsOfResult(afterAsOf, afterAsOf))
    expect(futureInferenceResult.verdict).toBe(QualificationVerdict.Rejected)
    expect(futureInferenceResult.violations).toContain(
      `${JevResearchPolicy.Candidate}:${calendar.sessionDate}:INFERENCE_SCOPE_MISMATCH`,
    )
    expect(futureInferenceResult.violations).toContain(
      `${JevResearchPolicy.Candidate}:${calendar.sessionDate}:FUTURE_COST_EVIDENCE`,
    )
  })

  test('rejects fills attributed to a different policy generation, wrong session decision, or outside the session window', () => {
    const { input, verifiedSources } = knownPayoffAssessmentFixture('NATIVE', 2)
    const candidateBook = input.policies.find((book) => book.policy === JevResearchPolicy.Candidate)
    const firstSessionDecisionId = candidateBook?.sessions[0]?.financial?.decisionIds[0]
    const secondSessionFillId = candidateBook?.sessions[1]?.financial?.fillIds.at(-1)
    const calendar = input.registration.calendar.sessions[1]
    if (firstSessionDecisionId === undefined || secondSessionFillId === undefined || calendar === undefined)
      throw new Error('Missing fill fixture')

    const foreignGen = Result.getOrThrow(
      evaluateSystemAssessment(
        {
          ...input,
          realism: {
            ...input.realism,
            fills: input.realism.fills.map((fill) =>
              fill.fillId === secondSessionFillId
                ? { ...fill, positionOwnerGenerationHash: testHash('other-gen') }
                : fill,
            ),
          },
        },
        verifiedSources,
      ),
    )
    expect(foreignGen.verdict).toBe(QualificationVerdict.Rejected)
    expect(foreignGen.violations).toContain(`FILL_POLICY_OR_SESSION_MISMATCH:${secondSessionFillId}`)

    const crossDecision = Result.getOrThrow(
      evaluateSystemAssessment(
        {
          ...input,
          realism: {
            ...input.realism,
            fills: input.realism.fills.map((fill) =>
              fill.fillId === secondSessionFillId ? { ...fill, decisionId: firstSessionDecisionId } : fill,
            ),
          },
        },
        verifiedSources,
      ),
    )
    expect(crossDecision.verdict).toBe(QualificationVerdict.Rejected)
    expect(crossDecision.violations).toContain(`FILL_POLICY_OR_SESSION_MISMATCH:${secondSessionFillId}`)

    const expiresAt = new Date(Date.parse(calendar.closeAt) + 1000).toISOString()
    for (const [label, filledAt, expected] of [
      ['+1ns', calendar.closeAt.replace('.000Z', '.000000001Z'), QualificationVerdict.Rejected],
      ['+1us', calendar.closeAt.replace('.000Z', '.000001Z'), QualificationVerdict.Rejected],
      ['+1ms', calendar.closeAt.replace('.000Z', '.001Z'), QualificationVerdict.Rejected],
      [
        '-1ns-before-open',
        new Date(Date.parse(calendar.openAt) - 1).toISOString().replace('.999Z', '.999999999Z'),
        QualificationVerdict.Rejected,
      ],
      ['exact-close-nanos', calendar.closeAt.replace('.000Z', '.000000000Z'), QualificationVerdict.Qualified],
      ['exact-close-seconds', calendar.closeAt.replace('.000Z', 'Z'), QualificationVerdict.Qualified],
    ] as const) {
      const result = Result.getOrThrow(
        evaluateSystemAssessment(
          {
            ...input,
            realism: {
              ...input.realism,
              fills: input.realism.fills.map((fill) =>
                fill.fillId === secondSessionFillId ? { ...fill, filledAt, expiresAt } : fill,
              ),
            },
          },
          verifiedSources,
        ),
      )
      expect(result.verdict, label).toBe(expected)
      if (expected === QualificationVerdict.Rejected)
        expect(result.violations, label).toContain(`FILL_POLICY_OR_SESSION_MISMATCH:${secondSessionFillId}`)
    }

    const decisionId = candidateBook?.sessions[1]?.financial?.decisionIds[0]
    if (decisionId === undefined) throw new Error('Missing decision fixture')
    for (const [label, decisionAt, expected] of [
      ['+1ns', calendar.closeAt.replace('.000Z', '.000000001Z'), QualificationVerdict.Rejected],
      ['+1us', calendar.closeAt.replace('.000Z', '.000001Z'), QualificationVerdict.Rejected],
      ['+1ms', calendar.closeAt.replace('.000Z', '.001Z'), QualificationVerdict.Rejected],
      [
        '-1ns-before-open',
        new Date(Date.parse(calendar.openAt) - 1).toISOString().replace('.999Z', '.999999999Z'),
        QualificationVerdict.Rejected,
      ],
      ['exact-close-nanos', calendar.closeAt.replace('.000Z', '.000000000Z'), QualificationVerdict.Rejected],
    ] as const) {
      const result = Result.getOrThrow(
        evaluateSystemAssessment(
          {
            ...input,
            realism: {
              ...input.realism,
              decisions: input.realism.decisions.map((decision) =>
                decision.decisionId === decisionId ? { ...decision, decisionAt } : decision,
              ),
            },
          },
          verifiedSources,
        ),
      )
      expect(result.verdict, label).toBe(expected)
      if (label === 'exact-close-nanos')
        expect(result.violations, label).not.toContain(`DECISION_POLICY_OR_SESSION_MISMATCH:${decisionId}`)
      else expect(result.violations, label).toContain(`DECISION_POLICY_OR_SESSION_MISMATCH:${decisionId}`)
    }
  })

  test('rejects zero-fill sessions claiming realized trading PnL or settlement rounding', () => {
    const { input, verifiedSources } = knownPayoffAssessmentFixture('NATIVE', 2)
    const candidateBook = input.policies.find((book) => book.policy === JevResearchPolicy.Candidate)
    const secondSession = candidateBook?.sessions[1]
    if (secondSession?.financial == null) throw new Error('Missing second session')
    const removed = new Set(secondSession.financial.fillIds)
    const result = Result.getOrThrow(
      evaluateSystemAssessment(
        {
          ...input,
          policies: input.policies.map((book) =>
            book.policy !== JevResearchPolicy.Candidate
              ? book
              : {
                  ...book,
                  sessions: book.sessions.map((session, index) =>
                    index !== 1 || session.financial === null
                      ? session
                      : {
                          ...session,
                          financial: {
                            ...session.financial,
                            fillIds: [],
                            filledNotionalMicros: '0',
                            completedEpisodes: 0,
                          },
                        },
                  ),
                },
          ),
          realism: {
            ...input.realism,
            expectedFillIds: input.realism.expectedFillIds.filter((id) => !removed.has(id)),
            fills: input.realism.fills.filter((fill) => !removed.has(fill.fillId)),
          },
        },
        verifiedSources,
      ),
    )
    expect(result.verdict).toBe(QualificationVerdict.Rejected)
    expect(result.violations).toContain(
      `${JevResearchPolicy.Candidate}:${secondSession.sessionDate}:ACTIVITY_WITHOUT_FILLS`,
    )
  })

  test('prospective v7 assessment requires verified incumbent execution source hash', () => {
    const base = knownPayoffAssessmentFixture('NATIVE', 2)
    if (base.input.registration.schemaVersion !== 'bayn.system-registration.v5')
      throw new Error('Expected native v5 registration')
    const registration = preparedAlphaRegistrationFixture(base.input.registration, {
      candidate: ResearchStrategyEngine.Jev,
      incumbent: ResearchStrategyEngine.Jev,
    })
    const { input, verifiedSources } = supportedAssessmentFixture(2, registration)
    const missing = Result.getOrThrow(evaluateSystemAssessment(input, verifiedSources))
    expect(missing.verdict).toBe(QualificationVerdict.Inconclusive)
    expect(missing.missing).toContain('MISSING_NATIVE_INCUMBENT_EXECUTION')

    const incumbentExecutionSourceHash = testHash('peer-incumbent-execution')
    verifiedSources.add(incumbentExecutionSourceHash)
    const qualified = Result.getOrThrow(
      evaluateSystemAssessment({ ...input, incumbentExecutionSourceHash }, verifiedSources),
    )
    expect(qualified.verdict).toBe(QualificationVerdict.Qualified)
  })

  test('retained v2-v5 assessments keep pre-change golden replay hashes when cut 1ms before close', () => {
    // Golden hashes recorded from main (26429e0f41519b6c9a52de7174b69e6c0d87c366) via economicjudge probes.
    const rejectedCases = [
      [
        JevAcceptanceVersion.RetainedV5,
        '99cf1cfdaff84cf8239e8e02d81c134a376664b06ef4f5b161a88688d1c44114',
        '0d66f0ffe5a04a51a9ccec76158912e3325a9e54ae741dd75a96aa8b80ce93df',
      ],
      [
        JevAcceptanceVersion.RetainedV4,
        'ef43b664c0ebc06ce7e8cdd226021211f951f72038bdcab87baf2d8db80df343',
        '300b6293d4974bd012eb7725ce8b45e5cf6a1a2c30cbfd501d979a189c53ab3a',
      ],
      [
        JevAcceptanceVersion.RetainedV3,
        '8a840c1322860c2f277e09c0824bb094382f5311d10bab3abc310068d9796804',
        '645b15ee95fa5343caeb7cd99fa7a05ef6bc8eb85cd1cb4eddd8e948e88971e9',
      ],
      [
        JevAcceptanceVersion.RetainedV2,
        'fe1e1d973624dea93f5b742df1f4d78a540c47fcf855c1589fd75cc135ee01ac',
        'ba155ffa472a7b0e0dc0773a97493779b6a3ef24836f9856fc8925d5e8f2041c',
      ],
    ] as const
    const supportedCases = [
      [
        JevAcceptanceVersion.RetainedV5,
        '6457ec0122d08046d267c02619f03c6bcb3d716dc519bfd40094d3d9119c831a',
        '60e1c8210f3e72581d1c6e8e747766de29aeb14a842e6fc78d3ed41ddc0bd913',
      ],
      [
        JevAcceptanceVersion.RetainedV4,
        'd7f76b19f0fb202d2c68da800b68a0d52f5a8f445d57caec0ca0426c4b97aa2f',
        '65882c8a63a5f8ccf8b80fa394a9d39b8acd87bfd05afde8549a0ff0c51845ff',
      ],
      [
        JevAcceptanceVersion.RetainedV3,
        '8530e77e07bf9a4dd9aab2be7dc787d5a4b15677d55253a34394a3199aeea037',
        '6dbafb47d5144d431b668d74da84008c7233441fe8884a2324010cb436cc55a5',
      ],
      [
        JevAcceptanceVersion.RetainedV2,
        '517448bd4f1699999483b406f97a34a2a13bc76e6dbf176921cab058270843f1',
        '6efdbd5b73c5cff4519fb631f26d6145908ad23bda260858237cf5fa5aa0c3a9',
      ],
    ] as const
    for (const [build, cases] of [
      [
        (version: JevAcceptanceVersion) => assessmentFixture(registrationFixture(undefined, 20, version)),
        rejectedCases,
      ],
      [
        (version: JevAcceptanceVersion) => supportedAssessmentFixture(20, registrationFixture(undefined, 20, version)),
        supportedCases,
      ],
    ] as const) {
      for (const [version, expectedInputHash, expectedAssessmentHash] of cases) {
        const fixture = build(version)
        const session = fixture.input.policies.find((p) => p.policy === JevResearchPolicy.Candidate)?.sessions[0]
        const calendar = fixture.input.registration.calendar.sessions[0]
        if (session === undefined || calendar === undefined) throw new Error('Missing retained fixture')
        const preClose = new Date(Date.parse(calendar.closeAt) - 1).toISOString()
        const inferenceEvidence = { ...(session.inferenceEvidence as Record<string, unknown>), asOf: preClose }
        fixture.verifiedSources.add(testHash(inferenceEvidence))
        const result = Result.getOrThrow(
          evaluateSystemAssessment(
            {
              ...fixture.input,
              policies: fixture.input.policies.map((p) =>
                p.policy !== JevResearchPolicy.Candidate
                  ? p
                  : {
                      ...p,
                      sessions: p.sessions.map((s, i) => (i === 0 ? { ...s, inferenceEvidence } : s)),
                    },
              ),
            },
            fixture.verifiedSources,
            version,
          ),
        )
        expect(result.inputHash, `${version}:input`).toBe(expectedInputHash)
        expect(result.assessmentHash, `${version}:assessment`).toBe(expectedAssessmentHash)
      }
    }
  })
})

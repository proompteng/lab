import { expect, test } from 'bun:test'
import { Result } from 'effect'

import { DecisionReadinessReason } from '../cycle/runner/readiness'
import { protectedAccountAdmission } from '../observe-composition/account-admission'
import { Reason } from '../risk'
import { decideAccountProtection } from './account-protection'
import { accountProtectionFixture } from './account-protection.test-support'
import { nativeJevFixture } from './native.test-support'
import { JevPurpose, decodeJevPortfolio } from './portfolio'

const heldAccount = async () => {
  const { preflight, policy, native, inputs } = await accountProtectionFixture()
  const { brokerState } = nativeJevFixture(JevPurpose.Manage, inputs.observedAt).portfolio
  const pass = {
    ...preflight,
    brokerState,
    report: { ...preflight.report, reconciliation: brokerState.reconciliation },
  }
  const generation = native.input.authorityGenerationHash
  const block = (riskContext = pass.riskContext) =>
    protectedAccountAdmission({ ...pass, riskContext }, policy, generation, inputs.observedAt, true)
  return { block, pass, generation, policy }
}

test('spare disjoint entry slots cannot override a drawdown or exhausted daily turnover', async () => {
  const { block, pass, generation, policy } = await heldAccount()
  expect(Result.isFailure(decodeJevPortfolio({ purpose: JevPurpose.Entry, brokerState: pass.brokerState }))).toBe(true)
  const waiting = block()
  expect(waiting?.readiness.reason).toBe(DecisionReadinessReason.AccountProtection)
  const inputs = waiting?.admissionProtection.inputs
  if (!inputs) throw new Error('Expected retained account protection inputs')
  expect(inputs.portfolio.concurrentDisjointPositions).toBe(true)
  expect(inputs.portfolio.brokerState.positions).toHaveLength(1)
  expect(decideAccountProtection(inputs, generation)?.reasons).toEqual([Reason.DrawdownExceeded])

  const cap = policy.maxDailyTradedNotionalMicros
  if (cap === null) throw new Error('Expected a finite daily turnover cap')
  const context = { ...pass.riskContext, peakEquityMicros: pass.brokerState.account.equityMicros }
  const atCap = block({ ...context, dailyTradedNotionalMicros: cap })
  expect(atCap?.readiness.reason).toBe(DecisionReadinessReason.TurnoverBudgetExhausted)
  expect(block({ ...context, dailyTradedNotionalMicros: (BigInt(cap) - 1n).toString() })).toBeUndefined()
})

test('a concurrent block proof cannot be reused at expiry or with missing or substituted account evidence', async () => {
  const { block, generation } = await heldAccount()
  const proof = block()?.admissionProtection
  if (!proof?.inputs) throw new Error('Expected retained account protection inputs')
  const { inputs } = proof
  const { portfolio } = inputs
  const emptied = { ...portfolio, brokerState: { ...portfolio.brokerState, positions: [] } }
  for (const invalid of [
    { observedAt: proof.validUntil },
    { accountingExact: false },
    { unknownMutationCount: 1 },
    { portfolio: emptied },
  ])
    expect(decideAccountProtection({ ...inputs, ...invalid }, generation)).toBeUndefined()
})

import { describe, expect, test } from 'bun:test'
import { Result } from 'effect'

import { canonicalHashV1Result, stableU128, stableU64 } from './hash'
import { InferenceStage, InferenceUsageStatus } from './inference-costs'
import {
  buildInferenceExpensePlan,
  decodeInferenceExpenseQuote,
  inferenceExpenseLedger,
  inferenceExpensePosting,
  inferenceExpenseRateCard,
  inferenceExpenseSchemaVersion,
  inferenceExpenseScope,
  InferenceExpenseCoverageIssue,
  makeInferenceExpenseQuote,
  makeInferenceExpenseQuoteDecoder,
  makeInferenceExpenseQuotes,
  verifyInferenceExpenseQuote,
  type InferenceExpenseQuote,
} from './inference-expense'
import { expenseCoverageFromEvidence, expenseRateFixture, expenseSourceFixture } from './inference-expense.test-support'
import { stagedCheckpointFixture } from './jev/entry-inference.test-support'
import { JevOutcome } from './jev/evidence'
import { JevResolutionStatus, makeJevResolution } from './jev/resolution'
import { entryEvaluationRequestFixture as stagedRequestFixture } from './jev/retained-jev.test-support'
import {
  conditionalEntryCompletionFixture as entryCompletionFixture,
  conditionalEntryRequestFixture as entryEvaluationRequestFixture,
  makeSequentialEvaluationReceipt as makeConditionalEvaluationReceipt,
} from './jev/retained-sequential-entry.test-support'
import type { LedgerAccountRecord, LedgerTransferRecord } from './ledger-plan/model'

const quote = (options: Parameters<typeof expenseSourceFixture>[0] = {}) =>
  Result.getOrThrow(makeInferenceExpenseQuote(expenseSourceFixture(options), expenseRateFixture))

describe('inference expense quote and deterministic plan', () => {
  test('verifies an undispatched zero expense without sending a zero transfer to TigerBeetle', () => {
    const source = expenseSourceFixture({ notDispatched: true })
    const priced = Result.getOrThrow(
      makeInferenceExpenseQuote(source, { schemaVersion: 'bayn.inference-rate-card.v1', rates: [] }),
    )
    expect(priced.line.usageStatus).toBe(InferenceUsageStatus.NotDispatched)
    expect(priced.line.estimatedCostPicoUsd).toBe('0')
    expect(priced.rate).toBeNull()
    const plan = Result.getOrThrow(buildInferenceExpensePlan([priced]))
    expect(plan.accounts).toHaveLength(2)
    expect(plan.transfers).toHaveLength(0)
    expect(Result.isSuccess(verifyInferenceExpenseQuote(source, priced))).toBe(true)
    for (const change of [
      { inputTokens: '1' },
      { outputTokens: '1' },
      { estimatedCostPicoUsd: '1' },
      { receiptHash: null },
      { rateHash: 'a'.repeat(64) },
    ]) {
      const { quoteHash: _hash, ...material } = { ...priced, line: { ...priced.line, ...change } }
      expect(
        Result.isFailure(
          decodeInferenceExpenseQuote({ ...material, quoteHash: Result.getOrThrow(canonicalHashV1Result(material)) }),
        ),
      ).toBe(true)
    }
  })

  test('records each sub-micro expense exactly without touching broker cash accounts', () => {
    const first = quote()
    const second = quote({ key: 'b' })
    const plan = Result.getOrThrow(buildInferenceExpensePlan([first, second]))
    expect(plan.accounts).toHaveLength(2)
    expect(plan.transfers).toHaveLength(2)
    expect(plan.transfers.map((transfer) => transfer.amount)).toEqual([42000n, 42000n])
    expect(plan.transfers.every((transfer) => transfer.ledger === inferenceExpenseLedger)).toBe(true)
    expect(plan.accounts.map((account) => account.code).sort((left, right) => left - right)).toEqual([230, 510])
    expect(plan.transfers.every((transfer) => transfer.debit_account_id !== transfer.credit_account_id)).toBe(true)
    expect(first.quoteHash).toBe(quote().quoteHash)
    expect(first.line.estimatedCostPicoUsd).toBe('42000')
  })

  test('replays identical quotes once and rejects a second price for the same request', () => {
    const first = quote()
    expect(Result.getOrThrow(buildInferenceExpensePlan([first, first])).transfers).toHaveLength(1)
    const changed = Result.getOrThrow(
      makeInferenceExpenseQuote(expenseSourceFixture(), {
        ...expenseRateFixture,
        rates: [{ ...expenseRateFixture.rates[0], inputMicrosPerMillionTokens: '43000' }],
      }),
    )
    expect(Result.isFailure(buildInferenceExpensePlan([first, changed]))).toBe(true)
    expect(Result.getOrThrow(buildInferenceExpensePlan([first])).transfers[0]?.id).toBe(
      Result.getOrThrow(buildInferenceExpensePlan([changed])).transfers[0]?.id,
    )
    const free = Result.getOrThrow(
      makeInferenceExpenseQuote(expenseSourceFixture(), {
        ...expenseRateFixture,
        rates: [{ ...expenseRateFixture.rates[0], inputMicrosPerMillionTokens: '0' }],
      }),
    )
    expect(Result.isFailure(buildInferenceExpensePlan([free, first]))).toBe(true)
  })

  test('prices rejected and permanently abandoned responses without enabling their decisions', () => {
    const rejected = quote({ rejected: true })
    const abandoned = quote({ key: 'b', abandoned: true })
    expect(rejected.line.usageStatus).toBe(InferenceUsageStatus.Rejected)
    const plan = Result.getOrThrow(buildInferenceExpensePlan([rejected, abandoned]))
    expect(plan.transfers).toHaveLength(2)
    expect(plan.transfers.reduce((sum, transfer) => sum + transfer.amount, 0n)).toBe(84000n)
  })

  test('preserves missing and unpriced usage without posting fabricated zero expenses', () => {
    const missing = quote({ missing: true })
    const unpriced = Result.getOrThrow(
      makeInferenceExpenseQuote(expenseSourceFixture({ key: 'b' }), {
        schemaVersion: 'bayn.inference-rate-card.v1',
        rates: [],
      }),
    )
    expect(missing.line.estimatedCostPicoUsd).toBeNull()
    expect(unpriced.line.inputTokens).toBe('1')
    expect(unpriced.line.estimatedCostPicoUsd).toBeNull()
    expect(Result.getOrThrow(buildInferenceExpensePlan([missing, unpriced]))).toEqual({ accounts: [], transfers: [] })
    const zero = quote({ inputTokens: 0 })
    expect(zero.line.estimatedCostPicoUsd).toBe('0')
    expect(Result.getOrThrow(buildInferenceExpensePlan([zero])).accounts).toHaveLength(2)
    expect(Result.getOrThrow(buildInferenceExpensePlan([zero])).transfers).toHaveLength(0)
  })

  test('a late metered receipt replaces the gap in request coverage and creates only one expense', () => {
    const missing = quote({ missing: true })
    const late = quote({ abandoned: true })
    expect(late.line.requestId).toBe(missing.line.requestId)
    expect(late.quoteHash).not.toBe(missing.quoteHash)
    expect(Result.getOrThrow(buildInferenceExpensePlan([missing, late])).transfers).toHaveLength(1)
  })

  test('binds account and session without including account identity in the quote', () => {
    const first = quote()
    const other = quote({ accountId: 'other-account' })
    expect(first.accountBindingHash).not.toBe(other.accountBindingHash)
    expect(JSON.stringify(first)).not.toContain('fixture-account')
    expect(
      Result.isFailure(verifyInferenceExpenseQuote(expenseSourceFixture({ accountId: 'other-account' }), first)),
    ).toBe(true)
    const laterCut = { ...expenseSourceFixture(), asOf: '1970-01-01T01:00:00.000Z' }
    expect(Result.getOrThrow(makeInferenceExpenseQuote(laterCut, expenseRateFixture)).quoteHash).toBe(first.quoteHash)
  })

  test('rejects a rehashed amount that differs from recorded usage and a corrupted receipt', () => {
    const valid = quote()
    const { quoteHash: _hash, ...material } = valid
    const forged = { ...material, line: { ...material.line, estimatedCostPicoUsd: '84000' } }
    expect(
      Result.isFailure(
        decodeInferenceExpenseQuote({ ...forged, quoteHash: Result.getOrThrow(canonicalHashV1Result(forged)) }),
      ),
    ).toBe(true)
    expect(
      Result.isFailure(makeInferenceExpenseQuote({ ...expenseSourceFixture(), receipt: {} }, expenseRateFixture)),
    ).toBe(true)
  })

  test.each(['input', 'result'])('rechecks the rate after a caller mutates a prior %s', (target) => {
    const decode = makeInferenceExpenseQuoteDecoder()
    const original = quote()
    const input = structuredClone(original)
    const result = Result.getOrThrow(decode(input))
    const changed = target === 'input' ? input : result
    if (changed.rate === null) throw new Error('Expected a priced quote')
    Object.assign(changed.rate, { source: 'revised fixture' })
    const { quoteHash: _, ...material } = changed
    Object.assign(changed, { quoteHash: Result.getOrThrow(canonicalHashV1Result(material)) })

    const error = Result.getOrThrow(Result.flip(decode(changed)))
    expect(error.message).toContain('price differs')
    expect(Result.getOrThrow(decode(original))).toEqual(original)
  })

  test('requires all claimed requests and verified frozen prices before claiming metered coverage', () => {
    const source = expenseSourceFixture()
    const { accountId: _account, sessionDate: _date, asOf: _cut, ...request } = source
    const priced = quote()
    const evidence = {
      schemaVersion: 'bayn.inference-cost-evidence.v2' as const,
      accountBindingHash: priced.accountBindingHash,
      sessionDate: source.sessionDate,
      asOf: source.asOf,
      requests: [request],
    }
    expect(Result.getOrThrow(expenseCoverageFromEvidence(evidence, source.accountId, [])).missingQuoteCount).toBe(1)
    expect(
      Result.getOrThrow(expenseCoverageFromEvidence(evidence, source.accountId, [{ quote: priced, verifiedAt: null }]))
        .completeMeteredCoverage,
    ).toBe(false)
    expect(
      Result.getOrThrow(
        expenseCoverageFromEvidence(evidence, source.accountId, [{ quote: priced, verifiedAt: source.asOf }]),
      ).completeMeteredCoverage,
    ).toBe(true)
    expect(Result.isFailure(expenseCoverageFromEvidence(evidence, 'other-account', []))).toBe(true)
    expect(
      Result.isFailure(
        expenseCoverageFromEvidence({ ...evidence, requests: [] }, source.accountId, [
          { quote: priced, verifiedAt: source.asOf },
        ]),
      ),
    ).toBe(true)
  })

  test('identifies each coverage gap without exposing account identity or request payloads', () => {
    const source = expenseSourceFixture({ missing: true })
    const { accountId, sessionDate, asOf, ...request } = source
    const gap = quote({ missing: true })
    const evidence = {
      schemaVersion: 'bayn.inference-cost-evidence.v2' as const,
      accountBindingHash: gap.accountBindingHash,
      sessionDate,
      asOf,
      requests: [request],
    }
    const missing = Result.getOrThrow(expenseCoverageFromEvidence(evidence, accountId, []))
    expect(missing.requestsWithCoverageIssues).toEqual([
      {
        requestId: gap.line.requestId,
        stage: InferenceStage.Jev,
        model: gap.line.model,
        purpose: gap.line.purpose,
        usageStatus: InferenceUsageStatus.Unknown,
        receiptHash: null,
        resolutionHash: gap.line.resolutionHash,
        issues: [InferenceExpenseCoverageIssue.MissingQuote],
      },
    ])
    const unverified = Result.getOrThrow(
      expenseCoverageFromEvidence(evidence, accountId, [{ quote: gap, verifiedAt: null }]),
    )
    expect(unverified.requestsWithCoverageIssues[0]?.issues).toEqual([
      InferenceExpenseCoverageIssue.UnverifiedLedger,
      InferenceExpenseCoverageIssue.UnknownUsage,
    ])
    const verified = Result.getOrThrow(
      expenseCoverageFromEvidence(evidence, accountId, [{ quote: gap, verifiedAt: asOf }]),
    )
    expect(verified.requestsWithCoverageIssues[0]?.issues).toEqual([InferenceExpenseCoverageIssue.UnknownUsage])
    expect(verified.completeMeteredCoverage).toBe(false)
    expect(JSON.stringify(verified.requestsWithCoverageIssues)).not.toContain(accountId)
    expect(JSON.stringify(verified.requestsWithCoverageIssues)).not.toContain('requestHash')
  })

  test('keeps a retained gap incomplete and verifies a later receipt against its original graph', () => {
    const source = expenseSourceFixture({ missing: true })
    const { accountId: _account, sessionDate: _date, asOf: _cut, ...request } = source
    const gap = quote({ missing: true })
    const evidence = {
      schemaVersion: 'bayn.inference-cost-evidence.v2' as const,
      accountBindingHash: gap.accountBindingHash,
      sessionDate: source.sessionDate,
      asOf: source.asOf,
      requests: [request],
    }
    const incomplete = Result.getOrThrow(
      expenseCoverageFromEvidence(evidence, source.accountId, [{ quote: gap, verifiedAt: source.asOf }]),
    )
    expect(incomplete.gapRequestCount).toBe(1)
    expect(incomplete.completeMeteredCoverage).toBe(false)
    const late = quote({ abandoned: true })
    const {
      accountId: _lateAccount,
      sessionDate: _lateDate,
      asOf: _lateCut,
      ...lateRequest
    } = expenseSourceFixture({ abandoned: true })
    const complete = Result.getOrThrow(
      expenseCoverageFromEvidence({ ...evidence, requests: [lateRequest] }, source.accountId, [
        { quote: gap, verifiedAt: source.asOf },
        { quote: late, verifiedAt: source.asOf },
      ]),
    )
    expect(complete.claimedRequestCount).toBe(1)
    expect(complete.completeMeteredCoverage).toBe(true)
  })

  const referencePlan = (quotes: readonly InferenceExpenseQuote[]) => {
    const accounts = new Map<bigint, LedgerAccountRecord>()
    const transfers = new Map<bigint, LedgerTransferRecord>()
    for (const current of quotes) {
      const amount = current.line.estimatedCostPicoUsd
      if (amount === null) continue
      const posting = inferenceExpensePosting(
        inferenceExpenseScope(current.accountBindingHash, current.sessionDate),
        'stage' in current.line && current.line.stage === InferenceStage.Chart
          ? `bayn.inference-expense.transfer.v2:${current.accountBindingHash}:${current.line.requestId}:CHART`
          : 'stage' in current.line && current.line.stage === InferenceStage.BaseStart
            ? `bayn.inference-expense.transfer.v3:${current.accountBindingHash}:${current.line.requestId}:BASE_START`
            : `bayn.inference-expense.transfer.v1:${current.accountBindingHash}:${current.line.requestId}`,
        current.quoteHash,
        BigInt(amount),
      )
      for (const account of posting.accounts) accounts.set(account.id, account)
      const transfer = posting.transfers[0]
      if (transfer !== undefined) transfers.set(transfer.id, transfer)
    }
    return { accounts: [...accounts.values()], transfers: [...transfers.values()] }
  }

  const quoteForSession = (
    sessionDate: `${number}-${number}-${number}`,
    options: Parameters<typeof expenseSourceFixture>[0] = {},
  ): InferenceExpenseQuote =>
    Result.getOrThrow(makeInferenceExpenseQuote({ ...expenseSourceFixture(options), sessionDate }, expenseRateFixture))

  test('matches per-quote postings across distinct accounts, sessions, duplicates, zero, and null quotes', () => {
    const aDay1Priced1 = quoteForSession('1970-01-01', { accountId: 'account-a', key: '1' })
    const aDay1Priced2 = quoteForSession('1970-01-01', { accountId: 'account-a', key: '2', inputTokens: 3 })
    const aDay1ZeroNotDispatched = quoteForSession('1970-01-01', {
      accountId: 'account-a',
      key: '3',
      notDispatched: true,
    })
    const aDay1Missing = quoteForSession('1970-01-01', { accountId: 'account-a', key: '4', missing: true })

    // Scope whose first seen quote is 0n followed by a >0n quote.
    const aDay2ZeroFirst = quoteForSession('1970-01-02', { accountId: 'account-a', key: '5', inputTokens: 0 })
    const aDay2Priced = quoteForSession('1970-01-02', { accountId: 'account-a', key: '6', inputTokens: 2 })

    const bDay1Priced = quoteForSession('1970-01-01', { accountId: 'account-b', key: '7' })
    // Scope containing only a 0n quote (must emit accounts and zero transfers).
    const bDay2ZeroOnly = quoteForSession('1970-01-02', { accountId: 'account-b', key: '8', inputTokens: 0 })
    // Scope containing only null-amount quotes (must emit zero accounts and zero transfers).
    const cDay3MissingOnly = quoteForSession('1970-01-03', { accountId: 'account-c', key: '9', missing: true })

    const interleaved = [
      cDay3MissingOnly,
      aDay1Missing,
      aDay2ZeroFirst,
      bDay1Priced,
      aDay1Priced1,
      aDay2Priced,
      aDay1Priced1,
      aDay1ZeroNotDispatched,
      bDay2ZeroOnly,
      aDay1Priced2,
      bDay1Priced,
    ]
    const plan = Result.getOrThrow(buildInferenceExpensePlan(interleaved))
    const expected = referencePlan(interleaved)
    expect(plan).toEqual(expected)
    expect(plan.accounts).toHaveLength(8)
    expect(plan.transfers).toHaveLength(4)
    expect(new Set(plan.accounts.map((account) => account.id)).size).toBe(8)
    expect(new Set(plan.accounts.map((account) => account.user_data_128)).size).toBe(4)
    expect(new Set(plan.accounts.map((account) => account.user_data_64)).size).toBe(4)
    expect(plan.accounts.map((account) => account.code)).toEqual([510, 230, 510, 230, 510, 230, 510, 230])
    expect(
      plan.transfers.every((transfer) =>
        plan.accounts.some((account) => account.id === transfer.debit_account_id && account.code === 510),
      ),
    ).toBe(true)
    expect(
      plan.transfers.every((transfer) =>
        plan.accounts.some((account) => account.id === transfer.credit_account_id && account.code === 230),
      ),
    ).toBe(true)
  })

  test('matches per-quote postings across openai and typesafe providers and CHART/BASE_START/JEV stages', () => {
    const request = entryEvaluationRequestFixture()
    const completion = entryCompletionFixture(request)
    const receipt = Result.getOrThrow(
      makeConditionalEvaluationReceipt(request, {
        startedAt: request.observedAt,
        completedAt: request.observedAt,
        outcome: { status: JevOutcome.Completed, completion },
      }),
    )
    const resolution = Result.getOrThrow(
      makeJevResolution(request, receipt, {
        schemaVersion: 'bayn.jev-evaluation-resolution.v1',
        requestId: request.requestId,
        status: JevResolutionStatus.Recorded,
        receiptHash: receipt.receiptHash,
      }),
    )
    const twoStage = Result.getOrThrow(
      makeInferenceExpenseQuotes(
        {
          accountId: 'multi-provider-account',
          sessionDate: '2026-10-25',
          asOf: request.expiresAt,
          requestId: request.requestId,
          cycleId: request.cycleId,
          authorityGenerationHash: request.authorityGenerationHash,
          request,
          receipt,
          resolution,
          handoff: completion.handoff,
        },
        inferenceExpenseRateCard,
      ),
    )

    const stagedRequest = stagedRequestFixture()
    const checkpoint = stagedCheckpointFixture(stagedRequest)
    const baseStartQuote = Result.getOrThrow(
      makeInferenceExpenseQuote(
        {
          accountId: 'multi-provider-account',
          sessionDate: '2026-10-25',
          asOf: stagedRequest.expiresAt,
          requestId: stagedRequest.requestId,
          cycleId: stagedRequest.cycleId,
          authorityGenerationHash: stagedRequest.authorityGenerationHash,
          request: stagedRequest,
          receipt: null,
          resolution: null,
          handoff: null,
          stagedCheckpoint: {
            claims: checkpoint.claims,
            terminals: checkpoint.terminals,
            skips: [],
          },
        },
        inferenceExpenseRateCard,
        InferenceStage.BaseStart,
      ),
    )
    const jev113Quote = quoteForSession('2026-10-25', { accountId: 'multi-provider-account', key: '9' })
    const quotes = [...twoStage, baseStartQuote, jev113Quote]
    expect(new Set(quotes.map((item) => item.rate?.provider))).toEqual(new Set(['openai', 'typesafe']))
    expect(new Set(quotes.flatMap((item) => ('stage' in item.line ? [item.line.stage] : [])))).toEqual(
      new Set([InferenceStage.Chart, InferenceStage.BaseStart, InferenceStage.Jev]),
    )
    expect(new Set(quotes.map((item) => item.line.model)).size).toBeGreaterThanOrEqual(2)

    const plan = Result.getOrThrow(buildInferenceExpensePlan(quotes))
    expect(plan).toEqual(referencePlan(quotes))
    expect(plan.accounts).toHaveLength(2)
    expect(plan.transfers).toHaveLength(4)
  })

  test('revalidates mutated quotes without caching by identity or aliasing returned accounts', () => {
    const original = quote()
    const firstPlan = Result.getOrThrow(buildInferenceExpensePlan([original]))
    expect(firstPlan.accounts[0]?.code).toBe(510)
    Object.assign(firstPlan.accounts[0]!, { code: 999 })

    const secondPlan = Result.getOrThrow(buildInferenceExpensePlan([original]))
    expect(secondPlan.accounts.map((account) => account.code)).toEqual([510, 230])

    const tamperedAmount = structuredClone(original)
    Object.assign(tamperedAmount.line, { estimatedCostPicoUsd: '99999' })
    expect(Result.isFailure(buildInferenceExpensePlan([tamperedAmount]))).toBe(true)

    const tamperedRate = structuredClone(original)
    if (tamperedRate.rate === null) throw new Error('Expected a priced quote')
    Object.assign(tamperedRate.rate, { source: 'tampered rate source' })
    const { quoteHash: _hash, ...material } = tamperedRate
    Object.assign(tamperedRate, { quoteHash: Result.getOrThrow(canonicalHashV1Result(material)) })

    const sameBatchError = Result.getOrThrow(Result.flip(buildInferenceExpensePlan([original, tamperedRate])))
    expect(sameBatchError.message).toContain('price differs')
    const isolatedError = Result.getOrThrow(Result.flip(buildInferenceExpensePlan([tamperedRate])))
    expect(isolatedError.message).toContain('price differs')
  })

  test('rejects cross-session and zero-vs-nonzero conflicts for the same request identity', () => {
    const day1 = quoteForSession('1970-01-01', { key: 'a', inputTokens: 1 })
    const day2 = quoteForSession('1970-01-02', { key: 'a', inputTokens: 1 })
    expect(Result.getOrThrow(Result.flip(buildInferenceExpensePlan([day1, day2]))).message).toBe(
      'Conflicting inference expense quotes share a request identity',
    )

    const zeroSameRequest = quoteForSession('1970-01-01', { key: 'a', inputTokens: 0 })
    expect(Result.getOrThrow(Result.flip(buildInferenceExpensePlan([zeroSameRequest, day1]))).message).toBe(
      'Conflicting inference expense quotes share a request identity',
    )
    expect(Result.getOrThrow(Result.flip(buildInferenceExpensePlan([day1, zeroSameRequest]))).message).toBe(
      'Conflicting inference expense quotes share a request identity',
    )

    const zeroOtherRequest = quoteForSession('1970-01-01', { key: 'b', inputTokens: 0 })
    const mixedPlan = Result.getOrThrow(buildInferenceExpensePlan([zeroOtherRequest, day1]))
    expect(mixedPlan.accounts).toHaveLength(2)
    expect(mixedPlan.transfers).toHaveLength(1)
    expect(mixedPlan.transfers[0]?.amount).toBe(42000n)
  })

  test('inferenceExpensePosting returns exact fields and fresh non-aliased account records', () => {
    const scope = inferenceExpenseScope('1'.repeat(64), '2026-10-25')
    const transferIdentity = `bayn.inference-expense.transfer.v1:${'1'.repeat(64)}:${'2'.repeat(64)}`
    const evidenceHash = '3'.repeat(64)

    const paid = inferenceExpensePosting(scope, transferIdentity, evidenceHash, 42000n)
    const zero = inferenceExpensePosting(scope, transferIdentity, evidenceHash, 0n)

    expect(paid.accounts[0]).toEqual({
      id: stableU128(`${scope}:account:510`),
      debits_pending: 0n,
      debits_posted: 0n,
      credits_pending: 0n,
      credits_posted: 0n,
      user_data_128: stableU128(scope),
      user_data_64: stableU64(scope),
      user_data_32: inferenceExpenseSchemaVersion,
      reserved: 0,
      ledger: inferenceExpenseLedger,
      code: 510,
      flags: 1 << 3,
      timestamp: 0n,
    })
    expect(paid.accounts[1]).toEqual({
      id: stableU128(`${scope}:account:230`),
      debits_pending: 0n,
      debits_posted: 0n,
      credits_pending: 0n,
      credits_posted: 0n,
      user_data_128: stableU128(scope),
      user_data_64: stableU64(scope),
      user_data_32: inferenceExpenseSchemaVersion,
      reserved: 0,
      ledger: inferenceExpenseLedger,
      code: 230,
      flags: 1 << 3,
      timestamp: 0n,
    })
    expect(paid.transfers).toEqual([
      {
        id: stableU128(transferIdentity),
        debit_account_id: stableU128(`${scope}:account:510`),
        credit_account_id: stableU128(`${scope}:account:230`),
        amount: 42000n,
        pending_id: 0n,
        user_data_128: stableU128(evidenceHash),
        user_data_64: stableU64(scope),
        user_data_32: inferenceExpenseSchemaVersion,
        timeout: 0,
        ledger: inferenceExpenseLedger,
        code: 1,
        flags: 0,
        timestamp: 0n,
      },
    ])
    expect(zero.accounts).toEqual(paid.accounts)
    expect(zero.transfers).toEqual([])
    expect(paid.accounts[0]).not.toBe(zero.accounts[0])
    expect(paid.accounts[1]).not.toBe(zero.accounts[1])
  })
})

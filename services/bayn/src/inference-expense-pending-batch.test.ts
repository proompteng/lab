import { expect, test } from 'bun:test'
import { Result, Schema } from 'effect'

import { canonicalHashV1Result } from './hash'
import { priceInferenceUsage } from './inference-costs'
import {
  buildInferenceExpensePlan,
  inferenceExpenseBatchSize,
  inferenceExpenseRateCard,
  makeInferenceExpenseQuotes,
  verifyInferenceExpenseQuote,
  verifyPendingInferenceExpenses,
  type InferenceExpenseSource,
} from './inference-expense'
import {
  entryEvaluationRequestFixture,
  entryCompletionFixture,
  stagedCheckpointFixture,
} from './jev/entry-inference.test-support'
import { makeJevEvaluationReceipt, JevOutcome } from './jev/evidence'
import { defaultJevProtocolDocument, retainedJevProtocolV49Document } from './jev/protocol'
import { makeJevResolution, JevResolutionStatus } from './jev/resolution'
import { IsoDateSchema } from './schemas'
import { accountTradingDate } from './time'

const sourceFixture = (
  observedAt = '2026-12-18T15:00:32.000Z',
  judgmentAt = observedAt,
  protocol: typeof defaultJevProtocolDocument | typeof retainedJevProtocolV49Document = defaultJevProtocolDocument,
): InferenceExpenseSource => {
  const request = entryEvaluationRequestFixture(observedAt, 'AAPL', undefined, protocol)
  const result = entryCompletionFixture(request)
  if (result.jev.status !== 'RECEIVED') throw new Error('Expected metered judgment')
  const completion = {
    ...result,
    completedAt: judgmentAt,
    jev: {
      ...result.jev,
      inference: { ...result.jev.inference, startedAt: judgmentAt, completedAt: judgmentAt },
    },
  }
  const receipt = Result.getOrThrow(
    makeJevEvaluationReceipt(request, {
      schemaVersion: 'bayn.jev-evaluation-receipt.v3',
      requestId: request.requestId,
      startedAt: observedAt,
      completedAt: completion.completedAt,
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
  return {
    accountId: 'pending-batch-test',
    sessionDate: Schema.decodeUnknownSync(IsoDateSchema)(accountTradingDate(observedAt)),
    asOf: request.expiresAt,
    requestId: request.requestId,
    cycleId: request.cycleId,
    authorityGenerationHash: request.authorityGenerationHash,
    request,
    receipt,
    resolution,
    handoff: completion.handoff,
    stagedCheckpoint: stagedCheckpointFixture(request),
  }
}
const rowsFor = (source: InferenceExpenseSource) =>
  Result.getOrThrow(makeInferenceExpenseQuotes(source, inferenceExpenseRateCard)).map((payload) => ({
    quoteHash: payload.quoteHash,
    payload,
    source: structuredClone(source),
  }))
const rehash = <T extends { quoteHash: string }>(quote: T) => {
  const { quoteHash: _, ...material } = quote
  return { ...material, quoteHash: Result.getOrThrow(canonicalHashV1Result(material)) }
}

test.each([
  ['2026-12-15T23:59:59.999Z', null],
  ['2026-12-16T00:00:00.000Z', '21000'],
  ['2026-12-31T23:59:59.999Z', '21000'],
  ['2027-01-01T00:00:00.000Z', '42000'],
] as const)('freezes the Jev 1.16 price at provider start %s even when projected later', (startedAt, price) => {
  const rows = rowsFor({ ...sourceFixture(startedAt), asOf: '2027-01-02T00:00:00.000Z' })
  const quotes = Result.getOrThrow(verifyPendingInferenceExpenses(rows))
  expect(quotes).toHaveLength(2)
  for (const { line, rate } of quotes) {
    expect(line.model).toBe('jev-1.16.0')
    if (price === null) {
      expect(rate).toBeNull()
      expect(line.estimatedCostPicoUsd).toBeNull()
      continue
    }
    if (rate === null) throw new Error('Missing Jev tariff')
    expect(rate.provider).toBe('typesafe')
    expect(rate.inputMicrosPerMillionTokens).toBe(price)
    expect(rate.outputMicrosPerMillionTokens).toBe('0')
    const usage = { inputTokens: 1_000_000n, outputTokens: 10_000n, cachedInputTokens: 0n, cacheWriteInputTokens: 0n }
    expect(Result.getOrThrow(priceInferenceUsage(usage, rate))).toBe(BigInt(price) * 1_000_000n)
  }
  const plan = Result.getOrThrow(buildInferenceExpensePlan(quotes))
  expect(plan.transfers.map(({ amount }) => amount).sort((a, b) => Number(a - b))).toEqual(
    price === null ? [] : [100n * BigInt(price), 200n * BigInt(price)],
  )
})

test('a single decision crossing UTC midnight freezes the two provider tariffs independently', () => {
  const source = sourceFixture('2026-12-31T23:59:59.999Z', '2027-01-01T00:00:00.000Z')
  const quotes = Result.getOrThrow(verifyPendingInferenceExpenses(rowsFor(source)))
  expect(quotes.map(({ line }) => ['stage' in line ? line.stage : null, line.estimatedCostPicoUsd])).toEqual([
    ['JEV', '8400000'],
    ['CHART', '2100000'],
  ])
  for (const quote of quotes) expect(Result.isSuccess(verifyInferenceExpenseQuote(source, quote))).toBe(true)
})

test('retained v49 charges both 1.14 stages at the original rate during the 1.16 promotion', () => {
  const at = '2026-12-18T15:00:32.000Z'
  const quotes = Result.getOrThrow(
    verifyPendingInferenceExpenses(rowsFor(sourceFixture(at, at, retainedJevProtocolV49Document))),
  )
  expect(quotes.map(({ line }) => [line.model, line.estimatedCostPicoUsd])).toEqual([
    ['jev-1.14.0', '8400000'],
    ['jev-1.14.0', '4200000'],
  ])
})

test('pending batches preserve individual validation and interleaved quote order', () => {
  const a = rowsFor(sourceFixture())
  const b = rowsFor(sourceFixture('2026-12-18T15:01:32.000Z'))
  const rows = a.flatMap((row, index) => [row, ...b.slice(index, index + 1)])
  expect(rows).toHaveLength(4)
  const expected = rows.map((row) => Result.getOrThrow(verifyInferenceExpenseQuote(row.source, row.payload)))
  const actual = Result.getOrThrow(verifyPendingInferenceExpenses(rows))
  expect(actual).toEqual(expected)
  expect(actual.map((quote) => quote.quoteHash)).toEqual(rows.map((row) => row.quoteHash))
})

test('pending batches preserve authenticated earlier prefixes alongside final stages', () => {
  const source = sourceFixture()
  const checkpoint = source.stagedCheckpoint
  if (checkpoint === undefined) throw new Error('Expected staged fixture')
  const early: InferenceExpenseSource = {
    ...source,
    receipt: null,
    resolution: null,
    handoff: null,
    stagedCheckpoint: {
      claims: checkpoint.claims.filter((claim) => claim.stage === 'CHART'),
      terminals: [],
      skips: [],
    },
  }
  const prior = Result.getOrThrow(makeInferenceExpenseQuotes(early, inferenceExpenseRateCard))
  expect(prior).toHaveLength(1)
  const rows = [...prior.map((payload) => ({ quoteHash: payload.quoteHash, payload, source })), ...rowsFor(source)]
  expect(Result.getOrThrow(verifyPendingInferenceExpenses(rows))).toEqual(
    rows.map((row) => Result.getOrThrow(verifyInferenceExpenseQuote(row.source, row.payload))),
  )
})

test('pending batches reject conflicting complete cuts even when request IDs match', () => {
  const rows = rowsFor(sourceFixture())
  const first = rows[0]
  const second = rows[1]
  if (first === undefined || second === undefined) throw new Error('Expected multiple stages')
  for (const changed of [
    { ...second.source, accountId: 'different-account' },
    { ...second.source, sessionDate: '2026-12-19' as const },
    { ...second.source, handoff: null },
    { ...second.source, asOf: '2026-12-18T15:01:01.000Z' },
  ]) {
    expect(Result.isFailure(verifyPendingInferenceExpenses([first, { ...second, source: changed }]))).toBe(true)
  }
})

test('every pending quote retains its row identity, hash, price and source association checks', () => {
  const rows = rowsFor(sourceFixture())
  const first = rows[0]
  const second = rows[1]
  if (first === undefined || second === undefined) throw new Error('Expected multiple stages')
  const incorrectPrice = rehash({ ...second.payload, line: { ...second.payload.line, estimatedCostPicoUsd: '1' } })
  const incorrectAccount = rehash({ ...second.payload, accountBindingHash: 'f'.repeat(64) })
  const other = rowsFor(sourceFixture('2026-12-18T15:01:32.000Z'))[0]
  if (other === undefined) throw new Error('Expected other request quote')
  for (const invalid of [
    { ...second, quoteHash: 'f'.repeat(64) },
    { ...second, payload: { ...second.payload, quoteHash: 'f'.repeat(64) } },
    { ...second, payload: incorrectPrice, quoteHash: incorrectPrice.quoteHash },
    { ...second, payload: incorrectAccount, quoteHash: incorrectAccount.quoteHash },
    { ...second, payload: other.payload, quoteHash: other.quoteHash },
  ]) {
    expect(Result.isFailure(verifyPendingInferenceExpenses([first, invalid]))).toBe(true)
  }
})

test('pending source reuse is local to one call and does not trust a previously validated mutable object', () => {
  const rows = rowsFor(sourceFixture())
  expect(Result.isSuccess(verifyPendingInferenceExpenses(rows))).toBe(true)
  const first = rows[0]
  if (first === undefined) throw new Error('Expected pending row')
  Object.assign(first.source, { accountId: 'mutated-account' })
  expect(Result.isFailure(verifyPendingInferenceExpenses([first]))).toBe(true)
})

test('pending batches retain the 64 quote bound without deduplicating or reordering accepted rows', () => {
  expect(Result.getOrThrow(verifyPendingInferenceExpenses([]))).toEqual([])
  const row = rowsFor(sourceFixture())[0]
  if (row === undefined) throw new Error('Expected pending row')
  expect(
    Result.getOrThrow(verifyPendingInferenceExpenses(Array.from({ length: inferenceExpenseBatchSize }, () => row))),
  ).toHaveLength(64)
  expect(
    Result.isFailure(verifyPendingInferenceExpenses(Array.from({ length: inferenceExpenseBatchSize + 1 }, () => row))),
  ).toBe(true)
})

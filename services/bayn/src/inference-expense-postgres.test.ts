import { expect, test } from 'bun:test'
import { Effect, Result } from 'effect'

import { canonicalHashV1Result, sha256 } from './hash'
import { makeInferenceExpenseQuote } from './inference-expense'
import { decodeInferenceExpenseSessionRows } from './inference-expense-postgres'
import { expenseRateFixture, expenseSourceFixture } from './inference-expense.test-support'

test('retains every valid cost record in a session beyond ten thousand quotes', async () => {
  const { quoteHash: _, ...template } = Result.getOrThrow(
    makeInferenceExpenseQuote(expenseSourceFixture(), expenseRateFixture),
  )
  const rows = Array.from({ length: 10_001 }, (_, index) => {
    const line = {
      ...template.line,
      requestId: sha256(`request-${index}`),
      receiptHash: sha256(`receipt-${index}`),
      resolutionHash: sha256(`resolution-${index}`),
    }
    const material = { ...template, line }
    const quoteHash = Result.getOrThrow(canonicalHashV1Result(material))
    return { quoteHash, payload: { ...material, quoteHash }, verifiedAt: '1970-01-01T00:01:00.001Z' }
  })
  const expected = rows.map((row) => row.quoteHash)
  expect(new Set(expected).size).toBe(10_001)
  const captured = await Effect.runPromise(decodeInferenceExpenseSessionRows(rows, template.sessionDate))
  expect(captured.map((row) => row.quote.quoteHash)).toEqual(expected)

  const tampered = captured.map(({ quote, verifiedAt }, index) => ({
    quoteHash: index === captured.length - 1 ? expected[0]! : quote.quoteHash,
    payload: quote,
    verifiedAt,
  }))
  const error = await Effect.runPromise(Effect.flip(decodeInferenceExpenseSessionRows(tampered, template.sessionDate)))
  expect(error.message).toContain('identity differs')
}, 15_000)

test('repeated session rates do not bypass strict decoding, quote hashes or usage pricing', async () => {
  const quote = Result.getOrThrow(makeInferenceExpenseQuote(expenseSourceFixture(), expenseRateFixture))
  const row = { quoteHash: quote.quoteHash, payload: quote, verifiedAt: null }
  const failureMessage = async (payload: { readonly quoteHash: string }) => {
    const next = { ...row, payload, quoteHash: payload.quoteHash }
    const error = await Effect.runPromise(
      Effect.flip(decodeInferenceExpenseSessionRows([row, next], quote.sessionDate)),
    )
    return error.message
  }

  for (const payload of [
    { ...quote, extra: true },
    { ...quote, line: { ...quote.line, extra: true } },
    { ...quote, rate: { ...quote.rate, extra: true } },
  ])
    expect(await failureMessage(payload)).toContain('malformed')

  const { quoteHash: _, ...material } = quote
  const changed = { ...material, line: { ...quote.line, inputTokens: '2' } }
  expect(await failureMessage({ ...changed, quoteHash: quote.quoteHash })).toContain('quote hash differs')
  const quoteHash = Result.getOrThrow(canonicalHashV1Result(changed))
  expect(await failureMessage({ ...changed, quoteHash })).toContain('price differs')
})

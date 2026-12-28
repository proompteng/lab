import { expect, test } from 'bun:test'
import { gzipSync } from 'node:zlib'
import { Deferred, Effect, Fiber, Result, Stream } from 'effect'
import { canonicalHashV1Result, sha256 } from '../hash'
import { readEquityExecutionTape, verifyPinnedEquityExecutionTape } from './equity-execution-tape'
import { equityExecutionTapeFixture } from './equity-execution-tape.test-support'

const range = { startAt: '2023-11-27T14:30:00.000Z', endAt: '2023-11-27T14:31:00.000Z' }
const scope = { universeId: 'equity', universeSymbolHash: 'a'.repeat(64), symbols: ['AAPL'] }
const quote = {
  kind: 'quote',
  symbol: 'AAPL',
  at: '2023-11-27T14:30:00.000000001Z',
  bid: 100,
  ask: 100.01,
  bidSize: 100,
  askSize: 200,
}
const trade = { kind: 'trade', symbol: 'AAPL', at: quote.at, price: 100 }
const nextTrade = { ...trade, at: '2023-11-27T14:30:00.000000002Z' }

test('a streamed SIP tape preserves exact quote identity and strictly preceding trade evidence', async () => {
  const { bytes, reference } = equityExecutionTapeFixture(range, [quote, trade, nextTrade])
  const chunks = Array.from({ length: Math.ceil(bytes.length / 7) }, (_, index) =>
    bytes.subarray(index * 7, index * 7 + 7),
  )
  const tape = await Effect.runPromise(readEquityExecutionTape(Stream.fromIterable(chunks), reference, scope))
  const openMs = Date.parse(range.startAt)

  expect(tape.timeAt(0)).toBe(openMs + 1)
  expect(tape.quoteAt('AAPL', openMs, null)).toBeUndefined()
  const mark = tape.quoteAt('AAPL', openMs + 1, null)
  expect(mark?.value.eventAt).toBe(quote.at)
  expect(mark?.recordHash).toBe(Result.getOrThrow(canonicalHashV1Result(quote)))
  expect(tape.entry(1)).toMatchObject({ kind: 'trade', quote: undefined })
  expect(tape.entry(2)).toMatchObject({ kind: 'trade', quote: mark })
  expect(tape.entry(3)).toBeUndefined()

  const source = { topic: 'bayn.research.alpaca-sip.quotes.v1', partition: 0, offset: '0', availableAtMs: openMs + 1 }
  expect(tape.quoteAt('AAPL', openMs + 1, source)).toEqual(mark)
  expect(tape.quoteAt('AAPL', openMs + 1, { ...source, offset: '1' })).toBeUndefined()
})

test('preflight refuses incomplete, oversized, altered, or out-of-order tapes', async () => {
  const valid = equityExecutionTapeFixture(range, [quote])
  const badOrder = equityExecutionTapeFixture(range, [nextTrade, quote])
  const truncated = valid.bytes.subarray(0, valid.bytes.length - 4)
  const oversized = gzipSync(' '.repeat(5000))
  const cases = [
    { ...valid, reference: { ...valid.reference, sha256: 'b'.repeat(64) }, message: 'digest differs' },
    { ...badOrder, message: 'order or scope differs' },
    { bytes: truncated, reference: { ...valid.reference, sha256: sha256(truncated) }, message: 'Invalid compressed' },
    { bytes: oversized, reference: { ...valid.reference, sha256: sha256(oversized) }, message: 'row exceeds' },
  ]
  for (const { bytes, reference, message } of cases) {
    const result = await Effect.runPromise(Effect.result(readEquityExecutionTape(Stream.make(bytes), reference, scope)))
    expect(Result.isFailure(result) && result.failure.message).toContain(message)
  }
})

test('streamed quotes retain the exchange session on both sides of the open', async () => {
  const extended = { ...range, startAt: '2023-11-27T14:29:00.000Z' }
  const before = { ...quote, at: '2023-11-27T14:29:59.999999999Z' }
  const { bytes, reference } = equityExecutionTapeFixture(extended, [before, quote])
  const tape = await Effect.runPromise(readEquityExecutionTape(Stream.make(bytes), reference, scope))
  expect(tape.entry(0)).toMatchObject({ kind: 'quote', quote: { value: { marketSession: 'pre' } } })
  expect(tape.entry(1)).toMatchObject({ kind: 'quote', quote: { value: { marketSession: 'regular' } } })
})

test('interrupting tape preflight releases the unfinished source once', async () => {
  const { bytes, reference } = equityExecutionTapeFixture(range, [quote])
  let finalized = 0
  await Effect.runPromise(
    Effect.gen(function* () {
      const opened = yield* Deferred.make<void>()
      const compressed = Stream.make(bytes).pipe(
        Stream.tap(() => Deferred.succeed(opened, undefined)),
        Stream.concat(Stream.never),
        Stream.ensuring(
          Effect.sync(() => {
            finalized++
          }),
        ),
      )
      const reader = yield* Effect.forkChild(readEquityExecutionTape(compressed, reference, scope))
      yield* Deferred.await(opened)
      yield* Fiber.interrupt(reader)
    }),
  )
  expect(finalized).toBe(1)
})

test('verifyPinnedEquityExecutionTape reads the verified header range and rejects tampered digests or headers', async () => {
  const valid = equityExecutionTapeFixture(range, [quote, trade, nextTrade])
  const tape = await Effect.runPromise(
    verifyPinnedEquityExecutionTape(Stream.make(valid.bytes), valid.reference.sha256, scope),
  )
  expect(tape.hash).toBe(valid.reference.sha256)
  expect(tape.startAt).toBe(range.startAt)
  expect(tape.endAt).toBe(range.endAt)
  expect(tape.symbols).toEqual(['AAPL'])

  const wrongDigest = await Effect.runPromise(
    Effect.result(verifyPinnedEquityExecutionTape(Stream.make(valid.bytes), 'b'.repeat(64), scope)),
  )
  expect(Result.isFailure(wrongDigest) && wrongDigest.failure.message).toContain('digest differs')

  const badInterval = equityExecutionTapeFixture({ startAt: range.endAt, endAt: range.startAt }, [quote])
  const badIntervalResult = await Effect.runPromise(
    Effect.result(verifyPinnedEquityExecutionTape(Stream.make(badInterval.bytes), badInterval.reference.sha256, scope)),
  )
  expect(Result.isFailure(badIntervalResult) && badIntervalResult.failure.message).toContain('interval differs')

  const emptyBytes = gzipSync('')
  const emptyResult = await Effect.runPromise(
    Effect.result(verifyPinnedEquityExecutionTape(Stream.make(emptyBytes), sha256(emptyBytes), scope)),
  )
  expect(Result.isFailure(emptyResult) && emptyResult.failure.message).toContain('missing symbol quotes')
})

test('fast tape event parser rejects excess properties while matching quote/trade decoding', async () => {
  const excessQuote = equityExecutionTapeFixture(range, [{ ...quote, extra: true }])
  const excessQuoteResult = await Effect.runPromise(
    Effect.result(readEquityExecutionTape(Stream.make(excessQuote.bytes), excessQuote.reference, scope)),
  )
  expect(Result.isFailure(excessQuoteResult)).toBe(true)

  const excessTrade = equityExecutionTapeFixture(range, [quote, { ...trade, extra: 1 }])
  const excessTradeResult = await Effect.runPromise(
    Effect.result(readEquityExecutionTape(Stream.make(excessTrade.bytes), excessTrade.reference, scope)),
  )
  expect(Result.isFailure(excessTradeResult)).toBe(true)
})

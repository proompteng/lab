import { expect, test } from 'bun:test'
import { Effect, Result } from 'effect'
import fc from 'fast-check'
import { PositionSide } from '../../../broker/alpaca/model'
import { JevClient } from '../../../jev/client'
import { EquityCutFeed } from '../../../market-data/sip/provenance'
import { checkProperty } from '../../../testing/property-test-support'
import {
  allocateIntradayPortfolio,
  applyJevDecisionImprovement,
  intradaySleeveRisk,
  iexStreams,
  planIntradayBreakeven,
  planIntradayEntries,
  prepareIntradayJevRequest,
  screenIntradayCandidate,
  type EntryEvidence,
  type ScreenedCandidate,
} from '../index'
import { checkpoint, clean, neutral, response, weak } from '../jev/decision-test-support'

const five = checkpoint()
const opening = checkpoint(1, 1, 9)
const decisions = (candidates: readonly ScreenedCandidate[], profile = clean) => {
  const batch = Result.getOrThrow(prepareIntradayJevRequest(candidates))
  return Result.getOrThrow(
    applyJevDecisionImprovement(
      batch,
      response(batch.request, () => profile),
    ),
  )
}

test('exact SPY five-minute headwind reduces the funded amount and never boosts an aligned side', () => {
  for (const [example, expected] of [
    [five, 7500],
    [checkpoint(14, -1), 10000],
  ] as const) {
    const { evidence, candidates, risk, account } = example
    const pair = evidence.spy!
    const c = screenIntradayCandidate(candidates[0], {
      ...evidence,
      spy: [pair[0], { ...pair[1], closePriceMicros: '499500000' }],
    })!
    expect(c.spyMultiplierBps).toBe(expected)
    const baseline = allocateIntradayPortfolio(risk, decisions([example.screened[0]]), account)
    const adjusted = allocateIntradayPortfolio(risk, decisions([c]), account)
    expect(adjusted.grossBps).toBe(Math.floor((baseline.grossBps * expected) / 10000))
    expect(adjusted.grossBps).toBeGreaterThan(0)
  }
})

test('unchecked or blocked targets, stale or non-IEX quotes, missing hedges and noncausal benchmarks are ineligible', async () => {
  const { evidence, candidates } = five
  const c = candidates[0]
  const quote = evidence.quotes.get(c.symbol)!
  const spy = evidence.spy!
  const nearlyThere = Number(c.targetPriceMicros - 1n) / 1_000_000
  expect(
    screenIntradayCandidate(
      { ...c, symbol: 'BTC/USD' },
      { ...evidence, quotes: new Map([['BTC/USD', { ...quote, symbol: 'BTC/USD' }]]) },
    ),
  ).toBeNull()
  expect(screenIntradayCandidate({ ...c, stopPriceMicros: -1n }, evidence)).toBeNull()
  expect(screenIntradayCandidate({ ...c, sessionFlatMinute: 385 }, evidence)).toBeNull()
  expect(screenIntradayCandidate({ ...c, exitByMinute: 206 }, evidence)).toBeNull()
  for (const change of [
    { obstructionBySlot: new Map() },
    { obstructionBySlot: new Map([[c.slot, c.targetPriceMicros]]) },
    { quotes: new Map([[c.symbol, { ...quote, bid_price: 99 }]]) },
    { quotes: new Map([[c.symbol, { ...quote, bid_price: nearlyThere - 0.01, ask_price: nearlyThere }]]) },
    { policy: { ...evidence.policy, feed: EquityCutFeed.Sip } },
    { observedAt: '2026-11-27T14:45:02.000Z' },
    { observedAt: '2026-11-27T14:44:59.999Z' },
    { spy: null },
    { spy: [spy[0], { ...spy[1], barStartAt: '2026-11-27T14:45:00.000Z' }] },
    { spy: [{ ...spy[0], symbol: 'QQQ' }, spy[1]] },
  ] satisfies Partial<EntryEvidence>[])
    expect(screenIntradayCandidate(c, { ...evidence, ...change })).toBeNull()
  const quotes = new Map(opening.evidence.quotes)
  quotes.delete('QQQ')
  const result = await Effect.runPromise(
    planIntradayEntries({ ...opening, evidence: { ...opening.evidence, quotes } }).pipe(
      Effect.provideService(JevClient, { evaluate: () => Effect.die('Ineligible cohort may not dispatch') }),
    ),
  )
  expect(result.entries).toEqual([])
  expect(result.assessment).toBeNull()
})

test('no Jev dispatch when the paired leg is full or the residual gross cannot fund both sides', async () => {
  for (const account of [
    { ...opening.account, exposure: [{ symbol: 'QQQ', weightBps: 2000 }] },
    { ...opening.account, grossCapBps: 1 },
    { ...opening.account, availableSlots: 0 },
  ]) {
    const result = await Effect.runPromise(
      planIntradayEntries({ ...opening, account }).pipe(
        Effect.provideService(JevClient, { evaluate: () => Effect.die('Unfundable cohort may not dispatch') }),
      ),
    )
    expect(result.assessment).toBeNull()
    expect(result.entries).toHaveLength(0)
  }
})
test('IEX capacity fails closed on bad history and keeps the strongest eligible proposal for the last stream', () => {
  const { account, risk, screened } = five
  const all = decisions(screened)
  const reservedSymbols = ['SPY', 'NET', 'AMAT', 'META']
  const one = allocateIntradayPortfolio(risk, all.toReversed(), { ...account, reservedSymbols })
  expect(one.streams.symbols).toHaveLength(10)
  expect(one.entries.map((e) => e.decision.candidate)).toEqual([all[0].candidate])
  const first = account.streams[0]
  if (first == null) throw new Error('Expected an acknowledged opening stream')
  for (const malformed of [
    { ...first, channels: 33 },
    { ...first, symbols: [...first.symbols, 'QQQ'] },
    { ...first, symbols: ['SPY'] },
  ])
    expect(() =>
      allocateIntradayPortfolio(risk, all, { ...account, streams: [malformed, ...account.streams.slice(1)] }),
    ).toThrow()
  expect(() => iexStreams(['BTC/USD'])).toThrow()
  expect(() => iexStreams(['AMD', 'INTC', 'MU', 'ANET', 'META', 'NFLX', 'NVDA', 'XBI'])).toThrow()
  expect(() => allocateIntradayPortfolio(risk, [{ ...all[0], jevMultiplierBps: 12501 }], account)).toThrow()
  expect(() =>
    allocateIntradayPortfolio(
      risk,
      [{ ...all[0], candidate: { ...all[0].candidate, spyMultiplierBps: 10001 } }],
      account,
    ),
  ).toThrow()
})

test('invalid broker bounds fail in the input error channel, never as a Jev outage or neutral sizing', async () => {
  const outcome = await Effect.runPromise(
    planIntradayEntries({
      ...five,
      account: { ...five.account, grossCapBps: -1 },
    }).pipe(
      Effect.provideService(JevClient, { evaluate: () => Effect.die('Invalid cohort may not dispatch') }),
      Effect.result,
    ),
  )
  expect(Result.isFailure(outcome) && outcome.failure._tag).toBe('IntradayInputError')
})

test('pre-existing exposure, matched QQQ and pending reservations share hard caps across the ranked cohort', () => {
  const { risk, account, screened } = opening
  const allocated = allocateIntradayPortfolio(risk, decisions(screened), {
    ...account,
    grossCapBps: 2_000,
    exposure: [{ symbol: 'QQQ', weightBps: 1_903 }],
  })
  expect(allocated.grossBps).toBe(1_999)
  expect(allocated.entries).toHaveLength(1)
  expect(allocated.entries[0]).toMatchObject({ weightBps: 48, qqqWeightBps: -48 })
  const reservedSymbols = ['SPY', 'META', 'NFLX', 'TSLA', 'HOOD', 'MU', 'PLTR']
  const pressured = allocateIntradayPortfolio(risk, decisions(screened), { ...account, reservedSymbols })
  expect(pressured.streams.channels).toBe(30)
  expect(pressured.entries.length).toBeGreaterThan(0)
  for (const entry of pressured.entries) expect(reservedSymbols).toContain(entry.decision.candidate.symbol)
  expect(
    allocateIntradayPortfolio(risk, decisions(five.screened), {
      ...five.account,
      streams: five.account.streams.slice(1),
    }).entries,
  ).toEqual([])
})

test('an incomplete return history cannot borrow a future day; a cap veto cannot be refilled by a toxic trade', () => {
  const risk = intradaySleeveRisk([{ session: five.account.session, returns: [1, 1, 1, 1] }], five.account.session)
  expect(risk).toMatchObject({ weights: [0.25, 0.25, 0.25, 0.25], neutral: true, scale: 1 })
  const toxic = decisions(five.screened, { ...clean, intact: 0.3 })
  expect(allocateIntradayPortfolio(risk, toxic, five.account).entries).toEqual([])
  expect(() => allocateIntradayPortfolio(risk, [], { ...five.account, grossCapBps: 20_001 })).toThrow()
  const openingDecision = decisions(opening.screened)[0]!
  if (openingDecision.candidate.intentUnits !== 'shares') throw new Error('Expected opening candidate')
  expect(
    allocateIntradayPortfolio(
      opening.risk,
      [{ ...openingDecision, candidate: { ...openingDecision.candidate, leaders: [] } }],
      opening.account,
    ).entries,
  ).toEqual([])
  expect(
    allocateIntradayPortfolio(
      opening.risk,
      [{ ...openingDecision, candidate: { ...openingDecision.candidate, qqqIntentShares: 1 } }],
      opening.account,
    ).entries,
  ).toEqual([])
  expect(() => allocateIntradayPortfolio(opening.risk, [openingDecision, openingDecision], opening.account)).toThrow()
  expect(() =>
    allocateIntradayPortfolio(
      opening.risk,
      [{ ...openingDecision, verdict: 'neutral', jevMultiplierBps: 12_500 }],
      opening.account,
    ),
  ).toThrow()
  expect(() =>
    allocateIntradayPortfolio({ ...opening.risk, weights: [0.25, 0.25, 0.25, Number.NaN] }, [], opening.account),
  ).toThrow()
  // Simultaneous opposing LONG and SHORT slots on the same symbol never co-allocate in one netting cohort.
  const fiveLong = decisions(five.screened)[0]!
  const fiveShort = decisions(checkpoint(14, -1).screened).find(
    (d) => d.candidate.symbol === fiveLong.candidate.symbol,
  )!
  const opposing = allocateIntradayPortfolio(
    five.risk,
    [
      { ...fiveLong, compositePriority: 200 },
      {
        ...fiveShort,
        candidate: { ...fiveShort.candidate, slot: fiveLong.candidate.slot + 1 },
        compositePriority: 100,
      },
    ],
    five.account,
  )
  expect(opposing.entries).toHaveLength(1)
  expect(opposing.entries[0]!.decision.candidate.side).toBe('LONG')
})

test('property: aggregate weight per symbol never exceeds 20%, including repeated hedges, working orders and Jev tilt', () => {
  checkProperty(
    'intraday-core-gross',
    fc.property(
      fc.integer({ min: 0, max: 2_000 }),
      fc.integer({ min: 0, max: 2_000 }),
      fc.integer({ min: 0, max: 16_000 }),
      fc.integer({ min: 0, max: 6 }),
      fc.boolean(),
      fc.constantFrom(weak, neutral, clean),
      (stock, qqq, free, availableSlots, paired, profile) => {
        const { account, screened, risk } = paired ? opening : five
        const exposure = [
          { symbol: screened[0].symbol, weightBps: stock },
          { symbol: 'QQQ', weightBps: qqq },
        ]
        const grossCapBps = stock + qqq + free
        const result = allocateIntradayPortfolio(risk, decisions(screened, profile), {
          ...account,
          availableSlots,
          exposure,
          grossCapBps,
        })
        expect(result.entries.length).toBeLessThanOrEqual(availableSlots)
        const ledger = new Map(exposure.map((e) => [e.symbol, e.weightBps]))
        for (const { decision, weightBps, qqqWeightBps } of result.entries) {
          const symbol = decision.candidate.symbol
          expect(result.streams.symbols).toContain(symbol)
          expect(qqqWeightBps).toBe(paired ? -weightBps : 0)
          ledger.set(symbol, (ledger.get(symbol) ?? 0) + weightBps)
          ledger.set('QQQ', ledger.get('QQQ')! - qqqWeightBps)
        }
        expect(result.streams.channels).toBeLessThanOrEqual(30)
        expect(Math.max(...ledger.values())).toBeLessThanOrEqual(2_000)
        expect([...ledger.values()].reduce((a, b) => a + b, 0)).toBe(result.grossBps)
        expect(result.grossBps).toBeLessThanOrEqual(grossCapBps)
      },
    ),
  )
})

test('native BE30 plan tightens only after a completed post-entry bar, never from future highs or pre-entry lows', () => {
  const input = {
    brokerOrderId: '22222222-2222-4222-8222-222222222222',
    currentClientOrderId: 'b1_prior_stop_leg',
    symbol: 'AMD',
    side: PositionSide.Long,
    entryPriceMicros: 100_000_000n,
    initialStopPriceMicros: 99_000_000n,
    currentStopPriceMicros: 99_000_000n,
    limitSlippageBps: 5,
    entryOccurredAt: '2026-11-27T14:45:00.000Z',
    observedAt: '2026-11-27T14:46:00.000Z',
    completedBars: [
      { barEndAt: '2026-11-27T14:45:00.000Z', highPriceMicros: 101_000_000n, lowPriceMicros: 99_000_000n },
      { barEndAt: '2026-11-27T14:46:00.000Z', highPriceMicros: 100_299_999n, lowPriceMicros: 99_900_000n },
      { barEndAt: '2026-11-27T14:47:00.000Z', highPriceMicros: 100_300_000n, lowPriceMicros: 99_700_000n },
    ],
  }
  for (const position of [
    input,
    { ...input, side: PositionSide.Short, initialStopPriceMicros: 101_000_000n, currentStopPriceMicros: 101_000_000n },
  ]) {
    expect(Result.getOrThrow(planIntradayBreakeven(position))._tag).toBe('Hold')
    expect(
      Result.getOrThrow(planIntradayBreakeven({ ...position, observedAt: '2026-11-27T14:47:00.000Z' })),
    ).toMatchObject({
      _tag: 'Replace',
      targetStopPriceMicros: 100_000_000n,
    })
  }
})
